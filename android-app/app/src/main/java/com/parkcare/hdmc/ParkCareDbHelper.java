package com.parkcare.hdmc;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.net.URLDecoder;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;

/**
 * Embedded SQLite database & API handler for standalone ParkCare Android APK.
 * Mirrors the Hubballi (HDMC) backend schema, security rules, and REST contracts.
 */
public class ParkCareDbHelper extends SQLiteOpenHelper {

    private static final String DB_NAME = "parkcare_mobile.db";
    private static final int DB_VERSION = 1;

    private static final List<String> HUBBALLI_AREAS = Arrays.asList(
            "HDMC", "Vidyanagar", "Keshwapur", "Deshpande Nagar",
            "Gokul Road", "Unkal", "Navanagar", "Old Hubballi"
    );

    private static final List<String> CATEGORIES = Arrays.asList(
            "Garbage and Waste", "Broken Benches", "Damaged Playground Equipment",
            "Streetlight Problems", "Water Supply Problems", "Damaged Walking Paths",
            "Garden Maintenance", "Other"
    );

    private static final List<String> STATUSES = Arrays.asList(
            "Submitted", "Under Review", "In Progress", "Resolved", "Rejected"
    );

    private static final List<String> PRIORITIES = Arrays.asList(
            "Low", "Medium", "High", "Urgent"
    );

    private static final List<String> SUPPORT_CATEGORIES = Arrays.asList(
            "Complaint Follow-up", "Location / Park Request",
            "Account Help", "Technical Issue", "Feedback"
    );

    private static final List<String> SUPPORT_STATUSES = Arrays.asList(
            "Open", "In Review", "Resolved"
    );

    private static final Pattern EMAIL_PATTERN = Pattern.compile("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$");
    private static final Pattern PHONE_PATTERN = Pattern.compile("^[0-9]{10,15}$");

    private final Context appContext;
    private long currentUserId = -1;

    public ParkCareDbHelper(Context context) {
        super(context, DB_NAME, null, DB_VERSION);
        this.appContext = context.getApplicationContext();
        this.currentUserId = appContext
                .getSharedPreferences("parkcare_session", Context.MODE_PRIVATE)
                .getLong("user_id", -1);
    }

    @Override
    public void onConfigure(SQLiteDatabase db) {
        super.onConfigure(db);
        db.setForeignKeyConstraintsEnabled(true);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL(
                "CREATE TABLE IF NOT EXISTS users (" +
                        "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                        "name TEXT NOT NULL," +
                        "email TEXT NOT NULL UNIQUE," +
                        "phone TEXT NOT NULL DEFAULT ''," +
                        "password TEXT NOT NULL," +
                        "role TEXT NOT NULL DEFAULT 'citizen' CHECK(role IN ('citizen','admin'))," +
                        "assigned_city TEXT DEFAULT NULL," +
                        "assigned_area TEXT DEFAULT NULL," +
                        "created_at TEXT NOT NULL DEFAULT (datetime('now'))" +
                        ")"
        );

        db.execSQL(
                "CREATE TABLE IF NOT EXISTS complaints (" +
                        "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                        "user_id INTEGER NOT NULL," +
                        "title TEXT NOT NULL," +
                        "description TEXT NOT NULL," +
                        "category TEXT NOT NULL," +
                        "city TEXT NOT NULL," +
                        "area TEXT NOT NULL," +
                        "park_name TEXT NOT NULL," +
                        "location TEXT NOT NULL DEFAULT ''," +
                        "latitude REAL DEFAULT NULL," +
                        "longitude REAL DEFAULT NULL," +
                        "image TEXT DEFAULT NULL," +
                        "status TEXT NOT NULL DEFAULT 'Submitted'," +
                        "priority TEXT NOT NULL DEFAULT 'Medium'," +
                        "admin_response TEXT NOT NULL DEFAULT ''," +
                        "created_at TEXT NOT NULL DEFAULT (datetime('now'))," +
                        "updated_at TEXT NOT NULL DEFAULT (datetime('now'))," +
                        "FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE" +
                        ")"
        );

        db.execSQL(
                "CREATE TABLE IF NOT EXISTS complaint_updates (" +
                        "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                        "complaint_id INTEGER NOT NULL," +
                        "admin_id INTEGER DEFAULT NULL," +
                        "status TEXT NOT NULL," +
                        "message TEXT NOT NULL DEFAULT ''," +
                        "is_read INTEGER NOT NULL DEFAULT 0," +
                        "created_at TEXT NOT NULL DEFAULT (datetime('now'))," +
                        "FOREIGN KEY(complaint_id) REFERENCES complaints(id) ON DELETE CASCADE," +
                        "FOREIGN KEY(admin_id) REFERENCES users(id) ON DELETE SET NULL" +
                        ")"
        );

        db.execSQL(
                "CREATE TABLE IF NOT EXISTS support_tickets (" +
                        "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                        "user_id INTEGER NOT NULL," +
                        "subject TEXT NOT NULL," +
                        "category TEXT NOT NULL," +
                        "message TEXT NOT NULL," +
                        "status TEXT NOT NULL DEFAULT 'Open'," +
                        "admin_reply TEXT NOT NULL DEFAULT ''," +
                        "replied_by INTEGER DEFAULT NULL," +
                        "created_at TEXT NOT NULL DEFAULT (datetime('now'))," +
                        "updated_at TEXT NOT NULL DEFAULT (datetime('now'))," +
                        "FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE," +
                        "FOREIGN KEY(replied_by) REFERENCES users(id) ON DELETE SET NULL" +
                        ")"
        );
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        onCreate(db);
    }

    private void setSessionUserId(long id) {
        this.currentUserId = id;
        appContext.getSharedPreferences("parkcare_session", Context.MODE_PRIVATE)
                .edit()
                .putLong("user_id", id)
                .apply();
    }

    private JSONObject getAuthUser() {
        if (currentUserId <= 0) return null;
        SQLiteDatabase db = getReadableDatabase();
        Cursor c = db.rawQuery(
                "SELECT id, name, email, phone, role, assigned_city, assigned_area, created_at FROM users WHERE id = ?",
                new String[]{String.valueOf(currentUserId)}
        );
        try {
            if (c.moveToFirst()) {
                return cursorRowToJson(c);
            }
            return null;
        } catch (Exception e) {
            return null;
        } finally {
            c.close();
        }
    }

    public boolean canAccessUpload(String filename) {
        JSONObject user = getAuthUser();
        if (user == null) return false;
        SQLiteDatabase db = getReadableDatabase();
        Cursor c = db.rawQuery(
                "SELECT user_id, city, area FROM complaints WHERE image = ?",
                new String[]{filename}
        );
        try {
            if (!c.moveToFirst()) return false;
            long ownerId = c.getLong(0);
            String city = c.getString(1);
            String role = user.optString("role");
            if ("citizen".equals(role)) {
                return ownerId == user.optLong("id");
            }
            if ("admin".equals(role)) {
                return "Hubballi".equals(city) && "Hubballi".equals(user.optString("assigned_city"));
            }
            return false;
        } finally {
            c.close();
        }
    }

    private static String hashPassword(String password) throws Exception {
        byte[] salt = new byte[16];
        new SecureRandom().nextBytes(salt);
        PBEKeySpec spec = new PBEKeySpec(password.toCharArray(), salt, 20000, 256);
        SecretKeyFactory skf = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256");
        byte[] hash = skf.generateSecret(spec).getEncoded();
        return Base64.encodeToString(salt, Base64.NO_WRAP) + ":" + Base64.encodeToString(hash, Base64.NO_WRAP);
    }

    private static boolean verifyPassword(String password, String stored) {
        try {
            String[] parts = stored.split(":");
            if (parts.length != 2) return false;
            byte[] salt = Base64.decode(parts[0], Base64.NO_WRAP);
            byte[] expected = Base64.decode(parts[1], Base64.NO_WRAP);
            PBEKeySpec spec = new PBEKeySpec(password.toCharArray(), salt, 20000, 256);
            SecretKeyFactory skf = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256");
            byte[] actual = skf.generateSecret(spec).getEncoded();
            return MessageDigest.isEqual(expected, actual);
        } catch (Exception e) {
            return false;
        }
    }

    public String handleRequest(String method, String urlStr, String bodyStr) {
        try {
            String path = urlStr;
            Map<String, String> query = new HashMap<>();
            int qIdx = urlStr.indexOf('?');
            if (qIdx >= 0) {
                path = urlStr.substring(0, qIdx);
                String qs = urlStr.substring(qIdx + 1);
                for (String pair : qs.split("&")) {
                    int eq = pair.indexOf('=');
                    if (eq > 0) {
                        String k = URLDecoder.decode(pair.substring(0, eq), "UTF-8");
                        String v = URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                        query.put(k, v);
                    }
                }
            }

            JSONObject body = (bodyStr != null && !bodyStr.trim().isEmpty())
                    ? new JSONObject(bodyStr)
                    : new JSONObject();

            if ("GET".equals(method) && "/api/locations".equals(path)) {
                return ok(handleLocations());
            }
            if ("GET".equals(method) && "/api/health".equals(path)) {
                return ok(new JSONObject().put("status", "ok").put("service", "ParkCare"));
            }
            if ("GET".equals(method) && "/api/auth/me".equals(path)) {
                JSONObject u = getAuthUser();
                return ok(new JSONObject().put("user", u != null ? u : JSONObject.NULL));
            }
            if ("GET".equals(method) && "/api/auth/admin-exists".equals(path)) {
                return ok(handleAdminExists());
            }
            if ("POST".equals(method) && "/api/auth/setup-admin".equals(path)) {
                return handleSetupFirstAdmin(body);
            }
            if ("POST".equals(method) && "/api/auth/register".equals(path)) {
                return handleRegister(body);
            }
            if ("POST".equals(method) && "/api/auth/login".equals(path)) {
                return handleLogin(body);
            }
            if ("POST".equals(method) && "/api/auth/logout".equals(path)) {
                setSessionUserId(-1);
                return ok(new JSONObject().put("message", "Logged out successfully."));
            }
            if ("PATCH".equals(method) && "/api/auth/profile".equals(path)) {
                return handleProfileUpdate(body);
            }

            // Citizen routes
            if ("POST".equals(method) && "/api/complaints/suggest-category".equals(path)) {
                return handleSuggestCategory(body);
            }
            if ("GET".equals(method) && "/api/complaints/notifications".equals(path)) {
                return handleNotifications();
            }
            if ("POST".equals(method) && "/api/complaints/notifications/read".equals(path)) {
                return handleNotificationsRead();
            }
            if ("GET".equals(method) && "/api/complaints/my".equals(path)) {
                return handleMyComplaints(query);
            }
            if ("POST".equals(method) && "/api/complaints".equals(path)) {
                return handleCreateComplaint(body);
            }
            if ("GET".equals(method) && path.startsWith("/api/complaints/")) {
                long id = parseId(path.substring("/api/complaints/".length()));
                return handleGetComplaintDetail(id, false);
            }

            // Support routes
            if ("GET".equals(method) && "/api/support/my".equals(path)) {
                return handleMySupport();
            }
            if ("POST".equals(method) && "/api/support".equals(path)) {
                return handleCreateSupport(body);
            }

            // Admin routes
            if ("GET".equals(method) && "/api/admin/stats".equals(path)) {
                return handleAdminStats();
            }
            if ("GET".equals(method) && "/api/admin/complaints".equals(path)) {
                return handleAdminComplaints(query);
            }
            if ("GET".equals(method) && path.startsWith("/api/admin/complaints/")) {
                long id = parseId(path.substring("/api/admin/complaints/".length()));
                return handleGetComplaintDetail(id, true);
            }
            if ("PATCH".equals(method) && path.startsWith("/api/admin/complaints/")) {
                long id = parseId(path.substring("/api/admin/complaints/".length()));
                return handleAdminUpdateComplaint(id, body);
            }
            if ("GET".equals(method) && "/api/admin/support".equals(path)) {
                return handleAdminSupportList();
            }
            if ("PATCH".equals(method) && path.startsWith("/api/admin/support/")) {
                long id = parseId(path.substring("/api/admin/support/".length()));
                return handleAdminSupportUpdate(id, body);
            }

            return err(404, "Endpoint not found.");
        } catch (Exception e) {
            return err(500, "Error: " + e.getMessage());
        }
    }

    private JSONObject handleLocations() throws Exception {
        JSONObject locs = new JSONObject();
        locs.put("Hubballi", new JSONArray(HUBBALLI_AREAS));
        return new JSONObject()
                .put("locations", locs)
                .put("categories", new JSONArray(CATEGORIES))
                .put("supportCategories", new JSONArray(SUPPORT_CATEGORIES));
    }

    private JSONObject handleAdminExists() throws Exception {
        SQLiteDatabase db = getReadableDatabase();
        Cursor c = db.rawQuery("SELECT COUNT(*) FROM users WHERE role = 'admin'", null);
        try {
            boolean exists = c.moveToFirst() && c.getInt(0) > 0;
            return new JSONObject().put("exists", exists).put("mobileLocal", true);
        } finally {
            c.close();
        }
    }

    private String handleSetupFirstAdmin(JSONObject body) throws Exception {
        SQLiteDatabase db = getWritableDatabase();
        Cursor c = db.rawQuery("SELECT COUNT(*) FROM users WHERE role = 'admin'", null);
        boolean exists;
        try {
            exists = c.moveToFirst() && c.getInt(0) > 0;
        } finally {
            c.close();
        }
        if (exists) {
            return err(403, "HDMC Admin account already exists. Please sign in.");
        }

        String name = body.optString("name", "").trim();
        String email = body.optString("email", "").trim().toLowerCase();
        String password = body.optString("password", "");

        if (name.length() < 2) return err(400, "Admin name must be at least 2 characters.");
        if (!EMAIL_PATTERN.matcher(email).matches()) return err(400, "Please enter a valid official email.");
        if (password.length() < 6) return err(400, "Password must be at least 6 characters.");

        Cursor dup = db.rawQuery("SELECT id FROM users WHERE email = ?", new String[]{email});
        try {
            if (dup.moveToFirst()) return err(409, "An account with this email already exists.");
        } finally {
            dup.close();
        }

        ContentValues cv = new ContentValues();
        cv.put("name", name);
        cv.put("email", email);
        cv.put("phone", "");
        cv.put("password", hashPassword(password));
        cv.put("role", "admin");
        cv.put("assigned_city", "Hubballi");
        cv.put("assigned_area", "HDMC");

        long id = db.insertOrThrow("users", null, cv);
        setSessionUserId(id);
        return okStatus(201, new JSONObject()
                .put("message", "HDMC Admin created successfully!")
                .put("user", getAuthUser()));
    }

    private String handleRegister(JSONObject body) throws Exception {
        String name = body.optString("name", "").trim();
        String email = body.optString("email", "").trim().toLowerCase();
        String phone = body.optString("phone", "").replaceAll("[\\s\\-()+]", "");
        String password = body.optString("password", "");
        String confirm = body.optString("confirmPassword", "");

        if (name.length() < 2 || name.length() > 80) return err(400, "Full name must be between 2 and 80 characters.");
        if (!EMAIL_PATTERN.matcher(email).matches()) return err(400, "Please provide a valid email address.");
        if (!PHONE_PATTERN.matcher(phone).matches()) return err(400, "Please provide a valid 10 to 15 digit phone number.");
        if (password.length() < 6) return err(400, "Password must be at least 6 characters long.");
        if (!confirm.isEmpty() && !password.equals(confirm)) return err(400, "Passwords do not match.");

        SQLiteDatabase db = getWritableDatabase();
        Cursor dup = db.rawQuery("SELECT id FROM users WHERE email = ?", new String[]{email});
        try {
            if (dup.moveToFirst()) return err(409, "An account with this email already exists.");
        } finally {
            dup.close();
        }

        ContentValues cv = new ContentValues();
        cv.put("name", name);
        cv.put("email", email);
        cv.put("phone", phone);
        cv.put("password", hashPassword(password));
        cv.put("role", "citizen");
        cv.putNull("assigned_city");
        cv.putNull("assigned_area");

        long id = db.insertOrThrow("users", null, cv);
        setSessionUserId(id);
        return okStatus(201, new JSONObject()
                .put("message", "Registration successful!")
                .put("user", getAuthUser()));
    }

    private String handleLogin(JSONObject body) throws Exception {
        String email = body.optString("email", "").trim().toLowerCase();
        String password = body.optString("password", "");
        String loginAs = body.optString("loginAs", "").trim().toLowerCase();

        if (!EMAIL_PATTERN.matcher(email).matches() || password.isEmpty()) {
            return err(400, "Email and password are required.");
        }

        SQLiteDatabase db = getReadableDatabase();
        Cursor c = db.rawQuery("SELECT id, password, role FROM users WHERE email = ?", new String[]{email});
        try {
            if (!c.moveToFirst()) return err(401, "Invalid email or password.");
            long id = c.getLong(0);
            String storedHash = c.getString(1);
            String role = c.getString(2);

            if (!verifyPassword(password, storedHash)) {
                return err(401, "Invalid email or password.");
            }
            if (!loginAs.isEmpty() && !loginAs.equals(role)) {
                return err(403, "admin".equals(loginAs)
                        ? "This account is not an Administrator account. Please use Citizen Login."
                        : "Administrator accounts must sign in using the Admin Login tab.");
            }
            setSessionUserId(id);
            return ok(new JSONObject()
                    .put("message", "Login successful.")
                    .put("user", getAuthUser()));
        } finally {
            c.close();
        }
    }

    private String handleProfileUpdate(JSONObject body) throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");

        String name = body.optString("name", "").trim();
        String phone = body.optString("phone", "").replaceAll("[\\s\\-()+]", "");

        if (name.length() < 2) return err(400, "Full name must be at least 2 characters.");
        if ("citizen".equals(user.optString("role")) && !PHONE_PATTERN.matcher(phone).matches()) {
            return err(400, "Please provide a valid 10 to 15 digit phone number.");
        }

        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("name", name);
        cv.put("phone", phone);
        db.update("users", cv, "id = ?", new String[]{String.valueOf(user.getLong("id"))});

        return ok(new JSONObject().put("message", "Profile updated.").put("user", getAuthUser()));
    }

    private String handleSuggestCategory(JSONObject body) throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (!"citizen".equals(user.optString("role"))) return err(403, "Citizen access required.");

        String text = (body.optString("title", "") + " " + body.optString("description", "")).toLowerCase();
        Map<String, List<String>> kw = new HashMap<>();
        kw.put("Garbage and Waste", Arrays.asList("garbage", "trash", "waste", "bin", "litter", "dump", "overflow"));
        kw.put("Broken Benches", Arrays.asList("bench", "seat", "wooden", "slat", "chair"));
        kw.put("Damaged Playground Equipment", Arrays.asList("swing", "slide", "seesaw", "playground", "kids", "chain"));
        kw.put("Streetlight Problems", Arrays.asList("light", "lamp", "streetlight", "bulb", "dark", "pole"));
        kw.put("Water Supply Problems", Arrays.asList("water", "leak", "pipe", "tap", "fountain", "drain"));
        kw.put("Damaged Walking Paths", Arrays.asList("path", "walkway", "pavement", "tile", "crack", "pothole"));
        kw.put("Garden Maintenance", Arrays.asList("grass", "weed", "tree", "plant", "lawn", "bush", "garden"));

        String bestCat = "Other";
        int bestScore = 0;
        for (Map.Entry<String, List<String>> entry : kw.entrySet()) {
            int score = 0;
            for (String w : entry.getValue()) {
                if (text.contains(w)) score++;
            }
            if (score > bestScore) {
                bestScore = score;
                bestCat = entry.getKey();
            }
        }
        return ok(new JSONObject().put("suggestedCategory", bestCat));
    }

    private String handleMyComplaints(Map<String, String> query) throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (!"citizen".equals(user.optString("role"))) return err(403, "Citizen access required.");

        long userId = user.getLong("id");
        StringBuilder sql = new StringBuilder("SELECT * FROM complaints WHERE user_id = ?");
        List<String> args = new ArrayList<>();
        args.add(String.valueOf(userId));

        String status = query.getOrDefault("status", "");
        String category = query.getOrDefault("category", "");
        String search = query.getOrDefault("search", "");

        if (!status.isEmpty() && !"All".equals(status)) {
            sql.append(" AND status = ?");
            args.add(status);
        }
        if (!category.isEmpty() && !"All".equals(category)) {
            sql.append(" AND category = ?");
            args.add(category);
        }
        if (!search.isEmpty()) {
            sql.append(" AND (title LIKE ? OR park_name LIKE ? OR location LIKE ? OR area LIKE ?)");
            String like = "%" + search + "%";
            args.add(like);
            args.add(like);
            args.add(like);
            args.add(like);
        }
        sql.append(" ORDER BY created_at DESC, id DESC");

        SQLiteDatabase db = getReadableDatabase();
        JSONArray list = queryToArray(db, sql.toString(), args.toArray(new String[0]));

        Cursor sc = db.rawQuery(
                "SELECT COUNT(*), " +
                        "SUM(CASE WHEN status='Submitted' THEN 1 ELSE 0 END), " +
                        "SUM(CASE WHEN status='Under Review' THEN 1 ELSE 0 END), " +
                        "SUM(CASE WHEN status='In Progress' THEN 1 ELSE 0 END), " +
                        "SUM(CASE WHEN status='Resolved' THEN 1 ELSE 0 END), " +
                        "SUM(CASE WHEN status='Rejected' THEN 1 ELSE 0 END) " +
                        "FROM complaints WHERE user_id = ?",
                new String[]{String.valueOf(userId)}
        );
        JSONObject summary = new JSONObject();
        try {
            if (sc.moveToFirst()) {
                summary.put("total", sc.getInt(0));
                summary.put("submitted", sc.getInt(1));
                summary.put("underReview", sc.getInt(2));
                summary.put("inProgress", sc.getInt(3));
                summary.put("resolved", sc.getInt(4));
                summary.put("rejected", sc.getInt(5));
            }
        } finally {
            sc.close();
        }

        return ok(new JSONObject().put("complaints", list).put("summary", summary));
    }

    private String handleCreateComplaint(JSONObject body) throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (!"citizen".equals(user.optString("role"))) return err(403, "Citizen access required.");

        String title = body.optString("title", "").trim();
        String description = body.optString("description", "").trim();
        String category = body.optString("category", "").trim();
        String city = body.optString("city", "").trim();
        String area = body.optString("area", "").trim();
        String parkName = body.optString("park_name", "").trim();
        String location = body.optString("location", "").trim();
        String priority = body.optString("priority", "Medium").trim();
        if (priority.isEmpty()) priority = "Medium";

        if (title.length() < 4) return err(400, "Complaint title must be at least 4 characters.");
        if (description.length() < 10) return err(400, "Description must be at least 10 characters.");
        if (!CATEGORIES.contains(category)) return err(400, "Please select a valid complaint category.");
        if (!"Hubballi".equals(city) || !HUBBALLI_AREAS.contains(area)) {
            return err(400, "Please select Hubballi and a valid area.");
        }
        if (parkName.length() < 2) return err(400, "Please enter a valid park name.");
        if (location.length() < 3) return err(400, "Please enter the landmark/location inside the park.");
        if (!PRIORITIES.contains(priority)) priority = "Medium";

        String imageFilename = saveBase64ImageIfAny(body.optString("imageBase64", ""));

        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("user_id", user.getLong("id"));
        cv.put("title", title);
        cv.put("description", description);
        cv.put("category", category);
        cv.put("city", city);
        cv.put("area", area);
        cv.put("park_name", parkName);
        cv.put("location", location);

        String latStr = body.optString("latitude", "").trim();
        String lngStr = body.optString("longitude", "").trim();
        if (!latStr.isEmpty() && !lngStr.isEmpty()) {
            try {
                cv.put("latitude", Double.parseDouble(latStr));
                cv.put("longitude", Double.parseDouble(lngStr));
            } catch (NumberFormatException ignored) {}
        }
        if (imageFilename != null) {
            cv.put("image", imageFilename);
        }
        cv.put("status", "Submitted");
        cv.put("priority", priority);

        long compId = db.insertOrThrow("complaints", null, cv);

        ContentValues ucv = new ContentValues();
        ucv.put("complaint_id", compId);
        ucv.putNull("admin_id");
        ucv.put("status", "Submitted");
        ucv.put("message", "Complaint submitted by citizen.");
        ucv.put("is_read", 1);
        db.insertOrThrow("complaint_updates", null, ucv);

        return okStatus(201, new JSONObject().put("message", "Complaint submitted!").put("id", compId));
    }

    private String saveBase64ImageIfAny(String dataUrl) {
        if (dataUrl == null || dataUrl.isEmpty() || !dataUrl.contains(",")) return null;
        try {
            String[] parts = dataUrl.split(",", 2);
            String header = parts[0].toLowerCase();
            String ext = header.contains("png") ? ".png" : header.contains("webp") ? ".webp" : ".jpg";
            byte[] bytes = Base64.decode(parts[1], Base64.DEFAULT);
            if (bytes.length > 5 * 1024 * 1024) return null;

            File dir = new File(appContext.getFilesDir(), "uploads");
            if (!dir.exists()) dir.mkdirs();
            String filename = UUID.randomUUID().toString() + ext;
            try (FileOutputStream fos = new FileOutputStream(new File(dir, filename))) {
                fos.write(bytes);
            }
            return filename;
        } catch (Exception e) {
            return null;
        }
    }

    private String handleNotifications() throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (!"citizen".equals(user.optString("role"))) return err(403, "Citizen access required.");

        SQLiteDatabase db = getReadableDatabase();
        JSONArray list = queryToArray(
                db,
                "SELECT cu.id, cu.complaint_id, cu.status, cu.message, cu.is_read, cu.created_at, " +
                        "c.title AS complaint_title, c.park_name, c.city, c.area, u.name AS admin_name " +
                        "FROM complaint_updates cu " +
                        "INNER JOIN complaints c ON c.id = cu.complaint_id " +
                        "INNER JOIN users u ON u.id = cu.admin_id " +
                        "WHERE c.user_id = ? AND cu.admin_id IS NOT NULL " +
                        "ORDER BY cu.created_at DESC, cu.id DESC LIMIT 30",
                new String[]{String.valueOf(user.getLong("id"))}
        );
        int unread = 0;
        for (int i = 0; i < list.length(); i++) {
            if (list.getJSONObject(i).optInt("is_read", 1) == 0) unread++;
        }
        return ok(new JSONObject().put("notifications", list).put("unreadCount", unread));
    }

    private String handleNotificationsRead() throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (!"citizen".equals(user.optString("role"))) return err(403, "Citizen access required.");

        SQLiteDatabase db = getWritableDatabase();
        db.execSQL(
                "UPDATE complaint_updates SET is_read = 1 WHERE complaint_id IN (SELECT id FROM complaints WHERE user_id = ?) AND admin_id IS NOT NULL",
                new Object[]{user.getLong("id")}
        );
        return ok(new JSONObject().put("message", "Marked as read."));
    }

    private String handleGetComplaintDetail(long id, boolean adminRoute) throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (id <= 0) return err(400, "Invalid complaint ID.");
        if (adminRoute && !"admin".equals(user.optString("role"))) return err(403, "Admin required.");

        SQLiteDatabase db = getReadableDatabase();
        JSONArray rows = queryToArray(
                db,
                "SELECT c.*, u.name AS citizen_name, u.email AS citizen_email, u.phone AS citizen_phone " +
                        "FROM complaints c INNER JOIN users u ON u.id = c.user_id WHERE c.id = ?",
                new String[]{String.valueOf(id)}
        );
        if (rows.length() == 0) return err(404, "Complaint not found.");
        JSONObject comp = rows.getJSONObject(0);

        if ("citizen".equals(user.optString("role"))) {
            if (comp.getLong("user_id") != user.getLong("id")) {
                return err(403, "Access denied.");
            }
        } else if (!"Hubballi".equals(comp.optString("city"))) {
            return err(403, "Access denied.");
        }

        JSONArray updates = queryToArray(
                db,
                "SELECT cu.id, cu.complaint_id, cu.admin_id, cu.status, cu.message, cu.created_at, " +
                        "COALESCE(u.name, 'Citizen') AS updated_by_name " +
                        "FROM complaint_updates cu LEFT JOIN users u ON u.id = cu.admin_id " +
                        "WHERE cu.complaint_id = ? ORDER BY cu.created_at ASC, cu.id ASC",
                new String[]{String.valueOf(id)}
        );
        return ok(new JSONObject().put("complaint", comp).put("updates", updates));
    }

    private String handleMySupport() throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (!"citizen".equals(user.optString("role"))) return err(403, "Citizen access required.");

        SQLiteDatabase db = getReadableDatabase();
        JSONArray tickets = queryToArray(
                db,
                "SELECT st.*, u.name AS replied_by_name FROM support_tickets st " +
                        "LEFT JOIN users u ON u.id = st.replied_by WHERE st.user_id = ? " +
                        "ORDER BY st.created_at DESC, st.id DESC",
                new String[]{String.valueOf(user.getLong("id"))}
        );
        return ok(new JSONObject()
                .put("tickets", tickets)
                .put("categories", new JSONArray(SUPPORT_CATEGORIES)));
    }

    private String handleCreateSupport(JSONObject body) throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (!"citizen".equals(user.optString("role"))) return err(403, "Citizen access required.");

        String subject = body.optString("subject", "").trim();
        String category = body.optString("category", "").trim();
        String message = body.optString("message", "").trim();

        if (subject.length() < 4) return err(400, "Subject must be at least 4 characters.");
        if (!SUPPORT_CATEGORIES.contains(category)) return err(400, "Select a valid support topic.");
        if (message.length() < 10) return err(400, "Message must be at least 10 characters.");

        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("user_id", user.getLong("id"));
        cv.put("subject", subject);
        cv.put("category", category);
        cv.put("message", message);
        cv.put("status", "Open");
        long id = db.insertOrThrow("support_tickets", null, cv);

        return okStatus(201, new JSONObject().put("message", "Support request submitted!").put("id", id));
    }

    private String handleAdminStats() throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (!"admin".equals(user.optString("role"))) return err(403, "Admin required.");

        String city = user.optString("assigned_city");
        SQLiteDatabase db = getReadableDatabase();

        Cursor tc = db.rawQuery(
                "SELECT COUNT(*), " +
                        "SUM(CASE WHEN status='Submitted' THEN 1 ELSE 0 END), " +
                        "SUM(CASE WHEN status='Under Review' THEN 1 ELSE 0 END), " +
                        "SUM(CASE WHEN status='In Progress' THEN 1 ELSE 0 END), " +
                        "SUM(CASE WHEN status='Resolved' THEN 1 ELSE 0 END), " +
                        "SUM(CASE WHEN priority IN ('High','Urgent') AND status NOT IN ('Resolved','Rejected') THEN 1 ELSE 0 END) " +
                        "FROM complaints WHERE city = ?",
                new String[]{city}
        );
        JSONObject totals = new JSONObject();
        try {
            if (tc.moveToFirst()) {
                int total = tc.getInt(0);
                int resolved = tc.getInt(4);
                totals.put("total", total);
                totals.put("pending", tc.getInt(1));
                totals.put("underReview", tc.getInt(2));
                totals.put("inProgress", tc.getInt(3));
                totals.put("resolved", resolved);
                totals.put("highPriorityOpen", tc.getInt(5));
                totals.put("resolutionRate", total > 0 ? Math.round((resolved * 100.0f) / total) : 0);
            }
        } finally {
            tc.close();
        }

        JSONArray byCat = queryToArray(db, "SELECT category, COUNT(*) AS count FROM complaints WHERE city = ? GROUP BY category", new String[]{city});
        JSONArray byStatus = queryToArray(db, "SELECT status, COUNT(*) AS count FROM complaints WHERE city = ? GROUP BY status", new String[]{city});
        return ok(new JSONObject().put("totals", totals).put("byCategory", byCat).put("byStatus", byStatus));
    }

    private String handleAdminComplaints(Map<String, String> query) throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (!"admin".equals(user.optString("role"))) return err(403, "Admin required.");

        String city = user.optString("assigned_city");
        StringBuilder sql = new StringBuilder(
                "SELECT c.*, u.name AS citizen_name, u.email AS citizen_email, u.phone AS citizen_phone " +
                        "FROM complaints c INNER JOIN users u ON u.id = c.user_id WHERE c.city = ?"
        );
        List<String> args = new ArrayList<>();
        args.add(city);

        String cat = query.getOrDefault("category", "");
        String st = query.getOrDefault("status", "");
        String pr = query.getOrDefault("priority", "");
        String search = query.getOrDefault("search", "");

        if (!cat.isEmpty() && !"All".equals(cat)) {
            sql.append(" AND c.category = ?");
            args.add(cat);
        }
        if (!st.isEmpty() && !"All".equals(st)) {
            sql.append(" AND c.status = ?");
            args.add(st);
        }
        if (!pr.isEmpty() && !"All".equals(pr)) {
            sql.append(" AND c.priority = ?");
            args.add(pr);
        }
        if (!search.isEmpty()) {
            sql.append(" AND (c.title LIKE ? OR c.park_name LIKE ? OR c.location LIKE ? OR u.name LIKE ?)");
            String like = "%" + search + "%";
            args.add(like);
            args.add(like);
            args.add(like);
            args.add(like);
        }
        sql.append(" ORDER BY c.created_at DESC, c.id DESC");

        SQLiteDatabase db = getReadableDatabase();
        JSONArray complaints = queryToArray(db, sql.toString(), args.toArray(new String[0]));
        return ok(new JSONObject().put("complaints", complaints));
    }

    private String handleAdminUpdateComplaint(long id, JSONObject body) throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (!"admin".equals(user.optString("role"))) return err(403, "Admin required.");

        String nextStatus = body.optString("status", "").trim();
        String nextPriority = body.optString("priority", "").trim();
        String response = body.optString("admin_response", "").trim();

        if (!STATUSES.contains(nextStatus)) return err(400, "Invalid status.");
        if (!PRIORITIES.contains(nextPriority)) return err(400, "Invalid priority.");

        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("status", nextStatus);
        cv.put("priority", nextPriority);
        cv.put("admin_response", response);
        db.update("complaints", cv, "id = ? AND city = ?", new String[]{String.valueOf(id), user.optString("assigned_city")});
        db.execSQL("UPDATE complaints SET updated_at = datetime('now') WHERE id = ?", new Object[]{id});

        ContentValues ucv = new ContentValues();
        ucv.put("complaint_id", id);
        ucv.put("admin_id", user.getLong("id"));
        ucv.put("status", nextStatus);
        ucv.put("message", response.isEmpty() ? "Status updated to " + nextStatus : response);
        ucv.put("is_read", 0);
        db.insertOrThrow("complaint_updates", null, ucv);

        return ok(new JSONObject().put("message", "Complaint updated."));
    }

    private String handleAdminSupportList() throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (!"admin".equals(user.optString("role"))) return err(403, "Admin required.");

        SQLiteDatabase db = getReadableDatabase();
        JSONArray tickets = queryToArray(
                db,
                "SELECT st.*, u.name AS citizen_name, u.email AS citizen_email, u.phone AS citizen_phone " +
                        "FROM support_tickets st INNER JOIN users u ON u.id = st.user_id " +
                        "ORDER BY st.created_at DESC, st.id DESC",
                null
        );
        return ok(new JSONObject().put("tickets", tickets));
    }

    private String handleAdminSupportUpdate(long id, JSONObject body) throws Exception {
        JSONObject user = getAuthUser();
        if (user == null) return err(401, "Authentication required.");
        if (!"admin".equals(user.optString("role"))) return err(403, "Admin required.");

        String nextStatus = body.optString("status", "").trim();
        String reply = body.optString("admin_reply", "").trim();
        if (!SUPPORT_STATUSES.contains(nextStatus)) return err(400, "Invalid ticket status.");

        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("status", nextStatus);
        cv.put("admin_reply", reply);
        cv.put("replied_by", user.getLong("id"));
        db.update("support_tickets", cv, "id = ?", new String[]{String.valueOf(id)});
        db.execSQL("UPDATE support_tickets SET updated_at = datetime('now') WHERE id = ?", new Object[]{id});

        return ok(new JSONObject().put("message", "Support ticket updated."));
    }

    private static long parseId(String s) {
        try {
            return Long.parseLong(s.trim());
        } catch (Exception e) {
            return -1;
        }
    }

    private static JSONArray queryToArray(SQLiteDatabase db, String sql, String[] args) throws Exception {
        JSONArray arr = new JSONArray();
        Cursor c = db.rawQuery(sql, args);
        try {
            while (c.moveToNext()) {
                arr.put(cursorRowToJson(c));
            }
            return arr;
        } finally {
            c.close();
        }
    }

    private static JSONObject cursorRowToJson(Cursor c) throws Exception {
        JSONObject obj = new JSONObject();
        for (int i = 0; i < c.getColumnCount(); i++) {
            String col = c.getColumnName(i);
            switch (c.getType(i)) {
                case Cursor.FIELD_TYPE_NULL:
                    obj.put(col, JSONObject.NULL);
                    break;
                case Cursor.FIELD_TYPE_INTEGER:
                    obj.put(col, c.getLong(i));
                    break;
                case Cursor.FIELD_TYPE_FLOAT:
                    obj.put(col, c.getDouble(i));
                    break;
                default:
                    obj.put(col, c.getString(i));
                    break;
            }
        }
        return obj;
    }

    private static String ok(JSONObject payload) throws Exception {
        return okStatus(200, payload);
    }

    private static String okStatus(int status, JSONObject payload) throws Exception {
        return new JSONObject().put("status", status).put("data", payload).toString();
    }

    private static String err(int status, String message) {
        try {
            return new JSONObject()
                    .put("status", status)
                    .put("data", new JSONObject().put("error", message))
                    .toString();
        } catch (Exception e) {
            return "{\"status\":500,\"data\":{\"error\":\"Internal error\"}}";
        }
    }
}
