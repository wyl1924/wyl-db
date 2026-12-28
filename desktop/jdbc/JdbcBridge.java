import java.io.BufferedReader;
import java.io.File;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.math.BigDecimal;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.sql.Blob;
import java.sql.Clob;
import java.sql.Connection;
import java.sql.Driver;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;

/**
 * Zero-dependency Java JDBC sidecar bridge for WYL DB.
 * Communicates with Electron main process via UTF-8 newline-delimited JSON on stdin/stdout.
 * Compiled targeting Java 8 bytecode so it runs on Corretto/OpenJDK 8, 11, 17, 21+.
 */
public class JdbcBridge {
    private static final int MAX_BINARY_PREVIEW = 64;
    private static final PrintStream OUT = createUtf8Out();

    private static PrintStream createUtf8Out() {
        try {
            return new PrintStream(System.out, true, "UTF-8");
        } catch (Exception e) {
            return System.out;
        }
    }
    private static final ExecutorService EXEC = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "wyl-jdbc-worker");
        t.setDaemon(true);
        return t;
    });

    private static volatile Connection conn = null;
    private static volatile URLClassLoader driverLoader = null;
    private static final AtomicReference<Statement> activeStmt = new AtomicReference<>(null);
    private static final Object WRITE_LOCK = new Object();

    public static void main(String[] args) throws Exception {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = in.readLine()) != null) {
            line = line.trim();
            if (line.isEmpty()) continue;
            final Map<String, Object> req;
            try {
                Object parsed = Json.parse(line);
                if (!(parsed instanceof Map)) {
                    sendError(null, "INVALID_REQUEST", "Request must be a JSON object");
                    continue;
                }
                @SuppressWarnings("unchecked")
                Map<String, Object> m = (Map<String, Object>) parsed;
                req = m;
            } catch (Exception e) {
                sendError(null, "PARSE_ERROR", e.getMessage());
                continue;
            }

            final Object id = req.get("id");
            final String cmd = str(req.get("cmd"));

            // Cancel runs immediately on reader thread so it can interrupt an active statement.
            if ("cancel".equals(cmd)) {
                Statement st = activeStmt.get();
                if (st != null) {
                    try { st.cancel(); } catch (Throwable ignored) {}
                }
                Map<String, Object> res = new LinkedHashMap<>();
                res.put("ok", true);
                sendOk(id, res);
                continue;
            }

            if ("close".equals(cmd)) {
                closeConn();
                Map<String, Object> res = new LinkedHashMap<>();
                res.put("closed", true);
                sendOk(id, res);
                break;
            }

            EXEC.submit(() -> {
                try {
                    if ("probe".equals(cmd)) {
                        handleProbe(id, req);
                    } else if ("connect".equals(cmd)) {
                        handleConnect(id, req);
                    } else if ("query".equals(cmd)) {
                        handleQuery(id, req);
                    } else {
                        sendError(id, "UNKNOWN_CMD", "Unknown command: " + cmd);
                    }
                } catch (SQLException e) {
                    sendError(id, e.getSQLState() != null ? e.getSQLState() : ("SQL_" + e.getErrorCode()), e.getMessage());
                } catch (Throwable t) {
                    sendError(id, t.getClass().getSimpleName(), t.getMessage() != null ? t.getMessage() : t.toString());
                }
            });
        }
        closeConn();
        EXEC.shutdownNow();
    }

    private static void handleProbe(Object id, Map<String, Object> req) throws Exception {
        String jarPath = str(req.get("jar"));
        String driverClass = str(req.get("driverClass"));
        File f = new File(jarPath);
        if (!f.isFile()) throw new IllegalArgumentException("JDBC JAR 不存在: " + jarPath);
        if (driverClass.isEmpty()) driverClass = discoverDriverClass(f);
        if (driverClass.isEmpty()) throw new IllegalArgumentException("无法从 JAR 自动识别 java.sql.Driver 实现类");
        URLClassLoader cl = new URLClassLoader(new URL[]{f.toURI().toURL()}, JdbcBridge.class.getClassLoader());
        try {
            Class<?> cls = Class.forName(driverClass, true, cl);
            Driver drv = (Driver) cls.getDeclaredConstructor().newInstance();
            Map<String, Object> res = new LinkedHashMap<>();
            res.put("ok", true);
            res.put("driverClass", driverClass);
            res.put("majorVersion", drv.getMajorVersion());
            res.put("minorVersion", drv.getMinorVersion());
            sendOk(id, res);
        } finally {
            try { cl.close(); } catch (Throwable ignored) {}
        }
    }

    private static void handleConnect(Object id, Map<String, Object> req) throws Exception {
        closeConn();
        String jarPath = str(req.get("jar"));
        String driverClass = str(req.get("driverClass"));
        String url = str(req.get("url"));
        String user = str(req.get("user"));
        String password = str(req.get("password"));
        int timeoutSec = Math.max(1, (int) num(req.get("timeoutSec"), 10));

        File f = new File(jarPath);
        if (!f.isFile()) throw new IllegalArgumentException("JDBC JAR 不存在: " + jarPath);
        if (driverClass.isEmpty()) driverClass = discoverDriverClass(f);
        if (driverClass.isEmpty()) throw new IllegalArgumentException("无法从 JAR 识别驱动类，请指定 driverClass");

        driverLoader = new URLClassLoader(new URL[]{f.toURI().toURL()}, JdbcBridge.class.getClassLoader());
        Class<?> cls = Class.forName(driverClass, true, driverLoader);
        Driver drv = (Driver) cls.getDeclaredConstructor().newInstance();

        Properties props = new Properties();
        if (!user.isEmpty()) props.setProperty("user", user);
        if (!password.isEmpty()) props.setProperty("password", password);
        // Helpful standard timeout hints where drivers honour them
        props.setProperty("connectTimeout", String.valueOf(timeoutSec * 1000));
        props.setProperty("loginTimeout", String.valueOf(timeoutSec));

        Connection c = drv.connect(url, props);
        if (c == null) throw new SQLException("驱动 " + driverClass + " 不接受连接串: " + url);
        conn = c;

        Map<String, Object> res = new LinkedHashMap<>();
        res.put("connected", true);
        res.put("driverClass", driverClass);
        try {
            res.put("productName", c.getMetaData().getDatabaseProductName());
            res.put("productVersion", c.getMetaData().getDatabaseProductVersion());
        } catch (Throwable ignored) {}
        sendOk(id, res);
    }

    private static void handleQuery(Object id, Map<String, Object> req) throws Exception {
        Connection c = conn;
        if (c == null || c.isClosed()) throw new SQLException("JDBC 连接未建立或已关闭");
        String sql = str(req.get("sql"));
        int maxRows = req.get("maxRows") == null ? Integer.MAX_VALUE : Math.max(1, (int) num(req.get("maxRows"), 50000));
        boolean raw = Boolean.TRUE.equals(req.get("raw"));
        Object autoCommitObj = req.get("autoCommit");
        if (autoCommitObj instanceof Boolean) {
            boolean want = (Boolean) autoCommitObj;
            if (c.getAutoCommit() != want) c.setAutoCommit(want);
        }

        @SuppressWarnings("unchecked")
        List<Object> params = req.get("params") instanceof List ? (List<Object>) req.get("params") : new ArrayList<>();

        long t0 = System.nanoTime();
        Statement stmt = null;
        try {
            boolean hasResultSet;
            if (!params.isEmpty()) {
                PreparedStatement ps = c.prepareStatement(sql);
                stmt = ps;
                activeStmt.set(ps);
                for (int i = 0; i < params.size(); i++) {
                    Object p = params.get(i);
                    if (p == null) ps.setObject(i + 1, null);
                    else ps.setObject(i + 1, p);
                }
                hasResultSet = ps.execute();
            } else {
                stmt = c.createStatement();
                activeStmt.set(stmt);
                hasResultSet = stmt.execute(sql);
            }

            // Skip empty intermediate update counts if a script returned a result set later
            int affected = -1;
            if (!hasResultSet) {
                affected = stmt.getUpdateCount();
                long ms = Math.round((System.nanoTime() - t0) / 1_000_000.0);
                Map<String, Object> res = new LinkedHashMap<>();
                res.put("columns", new ArrayList<>());
                res.put("rows", new ArrayList<>());
                res.put("affected", affected < 0 ? 0 : affected);
                res.put("truncated", false);
                res.put("durationMs", ms);
                sendOk(id, res);
                return;
            }

            ResultSet rs = stmt.getResultSet();
            ResultSetMetaData md = rs.getMetaData();
            int colCount = md.getColumnCount();
            List<Map<String, Object>> cols = new ArrayList<>(colCount);
            int[] colTypes = new int[colCount];
            for (int i = 1; i <= colCount; i++) {
                Map<String, Object> cm = new LinkedHashMap<>();
                cm.put("name", md.getColumnLabel(i));
                String tn = md.getColumnTypeName(i);
                if (tn != null && !tn.isEmpty()) cm.put("type", tn);
                cols.add(cm);
                colTypes[i - 1] = md.getColumnType(i);
            }

            List<List<Object>> rows = new ArrayList<>();
            boolean truncated = false;
            while (rs.next()) {
                if (rows.size() >= maxRows) {
                    truncated = true;
                    break;
                }
                List<Object> row = new ArrayList<>(colCount);
                for (int i = 1; i <= colCount; i++) {
                    row.add(readCell(rs, i, colTypes[i - 1], raw));
                }
                rows.add(row);
            }
            rs.close();
            long ms = Math.round((System.nanoTime() - t0) / 1_000_000.0);

            Map<String, Object> res = new LinkedHashMap<>();
            res.put("columns", cols);
            res.put("rows", rows);
            res.put("affected", null);
            res.put("truncated", truncated);
            res.put("durationMs", ms);
            sendOk(id, res);
        } finally {
            activeStmt.set(null);
            if (stmt != null) {
                try { stmt.close(); } catch (Throwable ignored) {}
            }
        }
    }

    private static Object readCell(ResultSet rs, int colIdx, int jdbcType, boolean raw) throws Exception {
        if (jdbcType == Types.BLOB || jdbcType == Types.BINARY || jdbcType == Types.VARBINARY || jdbcType == Types.LONGVARBINARY || jdbcType == Types.BIT) {
            byte[] bytes = null;
            if (jdbcType == Types.BLOB) {
                Blob b = rs.getBlob(colIdx);
                if (b != null) {
                    bytes = b.getBytes(1, (int) Math.min(b.length(), Integer.MAX_VALUE));
                    try { b.free(); } catch (Throwable ignored) {}
                }
            } else {
                Object o = rs.getObject(colIdx);
                if (o instanceof Boolean) return o;
                if (o instanceof byte[]) bytes = (byte[]) o;
                else if (o != null) return o.toString();
            }
            if (bytes == null) return null;
            if (raw) {
                Map<String, Object> tagged = new LinkedHashMap<>();
                tagged.put("__wyl_b64__", Base64.getEncoder().encodeToString(bytes));
                return tagged;
            }
            int len = Math.min(bytes.length, MAX_BINARY_PREVIEW);
            StringBuilder hex = new StringBuilder("0x");
            for (int i = 0; i < len; i++) {
                hex.append(String.format("%02X", bytes[i] & 0xFF));
            }
            if (bytes.length > MAX_BINARY_PREVIEW) {
                hex.append("…（").append(bytes.length).append(" 字节）");
            }
            return hex.toString();
        }
        if (jdbcType == Types.CLOB || jdbcType == Types.NCLOB) {
            Clob clob = rs.getClob(colIdx);
            if (clob == null) return null;
            String s = clob.getSubString(1, (int) Math.min(clob.length(), Integer.MAX_VALUE));
            try { clob.free(); } catch (Throwable ignored) {}
            return s;
        }
        if (jdbcType == Types.BOOLEAN) {
            boolean v = rs.getBoolean(colIdx);
            return rs.wasNull() ? null : v;
        }
        if (jdbcType == Types.TINYINT || jdbcType == Types.SMALLINT || jdbcType == Types.INTEGER) {
            int v = rs.getInt(colIdx);
            return rs.wasNull() ? null : v;
        }
        if (jdbcType == Types.BIGINT || jdbcType == Types.DECIMAL || jdbcType == Types.NUMERIC) {
            String s = rs.getString(colIdx);
            return s;
        }
        if (jdbcType == Types.FLOAT || jdbcType == Types.REAL || jdbcType == Types.DOUBLE) {
            double d = rs.getDouble(colIdx);
            if (rs.wasNull()) return null;
            return Double.isFinite(d) ? d : String.valueOf(d);
        }
        if (jdbcType == Types.DATE || jdbcType == Types.TIME || jdbcType == Types.TIMESTAMP || jdbcType == Types.TIMESTAMP_WITH_TIMEZONE) {
            String s = rs.getString(colIdx);
            if (s == null) return null;
            // Normalise "2026-12-01 12:00:00.0" -> "2026-12-01 12:00:00"
            return s.endsWith(".0") && s.length() == 21 ? s.substring(0, 19) : s;
        }
        Object val = rs.getObject(colIdx);
        if (val == null) return null;
        if (val instanceof BigDecimal) return ((BigDecimal) val).toPlainString();
        if (val instanceof Boolean || val instanceof Integer) return val;
        return val.toString();
    }

    private static String discoverDriverClass(File jarFile) {
        try (JarFile jf = new JarFile(jarFile)) {
            JarEntry entry = jf.getJarEntry("META-INF/services/java.sql.Driver");
            if (entry != null) {
                try (InputStream is = jf.getInputStream(entry);
                     BufferedReader r = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = r.readLine()) != null) {
                        int hash = line.indexOf('#');
                        if (hash >= 0) line = line.substring(0, hash);
                        line = line.trim();
                        if (!line.isEmpty()) return line;
                    }
                }
            }
        } catch (Throwable ignored) {}
        return "";
    }

    private static void closeConn() {
        Connection c = conn;
        conn = null;
        if (c != null) {
            try { c.close(); } catch (Throwable ignored) {}
        }
        URLClassLoader cl = driverLoader;
        driverLoader = null;
        if (cl != null) {
            try { cl.close(); } catch (Throwable ignored) {}
        }
    }

    private static void sendOk(Object id, Object result) {
        Map<String, Object> msg = new LinkedHashMap<>();
        msg.put("id", id);
        msg.put("ok", true);
        msg.put("result", result);
        synchronized (WRITE_LOCK) {
            OUT.println(Json.stringify(msg));
            OUT.flush();
        }
    }

    private static void sendError(Object id, String code, String message) {
        Map<String, Object> msg = new LinkedHashMap<>();
        msg.put("id", id);
        msg.put("ok", false);
        msg.put("code", code);
        msg.put("error", message == null ? code : message);
        synchronized (WRITE_LOCK) {
            OUT.println(Json.stringify(msg));
            OUT.flush();
        }
    }

    private static String str(Object o) {
        return o == null ? "" : String.valueOf(o);
    }

    private static double num(Object o, double def) {
        if (o instanceof Number) return ((Number) o).doubleValue();
        if (o == null) return def;
        try { return Double.parseDouble(String.valueOf(o)); } catch (Exception e) { return def; }
    }

    /** Minimal strict JSON parser & serializer (zero external dependencies). */
    static class Json {
        private final String s;
        private int pos;

        private Json(String s) { this.s = s; }

        static Object parse(String s) {
            return new Json(s).readValue();
        }

        private void skipWs() {
            while (pos < s.length() && Character.isWhitespace(s.charAt(pos))) pos++;
        }

        private Object readValue() {
            skipWs();
            if (pos >= s.length()) throw new IllegalArgumentException("Unexpected end of JSON");
            char c = s.charAt(pos);
            if (c == '{') return readObject();
            if (c == '[') return readArray();
            if (c == '"') return readString();
            if (c == 't') { pos += 4; return Boolean.TRUE; }
            if (c == 'f') { pos += 5; return Boolean.FALSE; }
            if (c == 'n') { pos += 4; return null; }
            return readNumber();
        }

        private Map<String, Object> readObject() {
            Map<String, Object> m = new LinkedHashMap<>();
            pos++; // {
            skipWs();
            if (pos < s.length() && s.charAt(pos) == '}') { pos++; return m; }
            while (pos < s.length()) {
                skipWs();
                String k = readString();
                skipWs();
                if (s.charAt(pos) != ':') throw new IllegalArgumentException("Expected ':'");
                pos++;
                Object v = readValue();
                m.put(k, v);
                skipWs();
                char ch = s.charAt(pos++);
                if (ch == '}') break;
                if (ch != ',') throw new IllegalArgumentException("Expected ',' or '}'");
            }
            return m;
        }

        private List<Object> readArray() {
            List<Object> list = new ArrayList<>();
            pos++; // [
            skipWs();
            if (pos < s.length() && s.charAt(pos) == ']') { pos++; return list; }
            while (pos < s.length()) {
                list.add(readValue());
                skipWs();
                char ch = s.charAt(pos++);
                if (ch == ']') break;
                if (ch != ',') throw new IllegalArgumentException("Expected ',' or ']'");
            }
            return list;
        }

        private String readString() {
            if (s.charAt(pos) != '"') throw new IllegalArgumentException("Expected '\"'");
            pos++;
            StringBuilder sb = new StringBuilder();
            while (pos < s.length()) {
                char c = s.charAt(pos++);
                if (c == '"') return sb.toString();
                if (c == '\\') {
                    char e = s.charAt(pos++);
                    switch (e) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            String hex = s.substring(pos, pos + 4);
                            pos += 4;
                            sb.append((char) Integer.parseInt(hex, 16));
                            break;
                        default: sb.append(e);
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("Unterminated string");
        }

        private Number readNumber() {
            int start = pos;
            while (pos < s.length() && "-+0123456789.eE".indexOf(s.charAt(pos)) >= 0) pos++;
            String num = s.substring(start, pos);
            if (num.indexOf('.') >= 0 || num.indexOf('e') >= 0 || num.indexOf('E') >= 0) return Double.parseDouble(num);
            long lv = Long.parseLong(num);
            if (lv >= Integer.MIN_VALUE && lv <= Integer.MAX_VALUE) return (int) lv;
            return lv;
        }

        static String stringify(Object v) {
            StringBuilder sb = new StringBuilder();
            write(sb, v);
            return sb.toString();
        }

        @SuppressWarnings("unchecked")
        private static void write(StringBuilder sb, Object v) {
            if (v == null) { sb.append("null"); return; }
            if (v instanceof Boolean || v instanceof Number) { sb.append(v); return; }
            if (v instanceof String) { writeStr(sb, (String) v); return; }
            if (v instanceof Map) {
                sb.append('{');
                boolean first = true;
                for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) {
                    if (!first) sb.append(',');
                    first = false;
                    writeStr(sb, String.valueOf(e.getKey()));
                    sb.append(':');
                    write(sb, e.getValue());
                }
                sb.append('}');
                return;
            }
            if (v instanceof List) {
                sb.append('[');
                boolean first = true;
                for (Object item : (List<Object>) v) {
                    if (!first) sb.append(',');
                    first = false;
                    write(sb, item);
                }
                sb.append(']');
                return;
            }
            writeStr(sb, String.valueOf(v));
        }

        private static void writeStr(StringBuilder sb, String s) {
            sb.append('"');
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                switch (c) {
                    case '"': sb.append("\\\""); break;
                    case '\\': sb.append("\\\\"); break;
                    case '\b': sb.append("\\b"); break;
                    case '\f': sb.append("\\f"); break;
                    case '\n': sb.append("\\n"); break;
                    case '\r': sb.append("\\r"); break;
                    case '\t': sb.append("\\t"); break;
                    default:
                        if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                        else sb.append(c);
                }
            }
            sb.append('"');
        }
    }
}
