import os
import re
import sqlite3
import socket
from datetime import datetime, timezone, timedelta
from io import BytesIO

try:
    from zoneinfo import ZoneInfo
    PH_TZ = ZoneInfo("Asia/Manila")
except Exception:
    PH_TZ = timezone(timedelta(hours=8))

import bcrypt
import openpyxl
from docx import Document
from flask import Flask, request, jsonify, send_from_directory, send_file, redirect
from flask_socketio import SocketIO, emit
from werkzeug.utils import secure_filename

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
UPLOAD_DIR = os.path.join(BASE_DIR, "uploads")
os.makedirs(UPLOAD_DIR, exist_ok=True)

# Serve HTML, CSS, and JS files directly from the root project folder
app = Flask(__name__, static_folder=BASE_DIR, static_url_path="")
app.config["MAX_CONTENT_LENGTH"] = 15 * 1024 * 1024
socketio = SocketIO(app, cors_allowed_origins="*")

DB_PATH = os.path.join(BASE_DIR, "events.db")


# ==========================================
# PHILIPPINE STANDARD TIME (PST) HELPER
# ==========================================
def get_philippine_time():
    now = datetime.now(PH_TZ)
    return now.strftime("%Y-%m-%d %I:%M:%S %p")


# ==========================================
# DATABASE INITIALIZATION & MIGRATIONS
# ==========================================
def get_db():
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def ensure_column(conn, table_name, col_name, col_def):
    cols = [row["name"] for row in conn.execute(f"PRAGMA table_info({table_name})").fetchall()]
    if col_name not in cols:
        conn.execute(f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_def}")


def ensure_admin_workspace(conn, owner_username):
    owner = (owner_username or "admin").strip()
    existing = conn.execute(
        "SELECT admin_owner FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)",
        (owner,)
    ).fetchone()
    if not existing:
        conn.execute(
            """
            INSERT INTO admin_workspaces (admin_owner, event_title, active_file, user_name, user_role, user_pic)
            VALUES (?, 'WELCOME TO THE EVENT', '', ?, 'Event Manager', '')
            """,
            (owner, owner)
        )


def init_db():
    conn = get_db()
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS guests (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            admin_owner TEXT DEFAULT 'admin',
            name TEXT,
            nickname TEXT,
            category TEXT,
            seat_plan TEXT,
            status TEXT DEFAULT 'Not Checked-In',
            check_in_time TEXT
        );

        CREATE TABLE IF NOT EXISTS system_users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'user',
            admin_owner TEXT DEFAULT 'admin',
            created_at TEXT
        );

        CREATE TABLE IF NOT EXISTS activity_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            admin_owner TEXT DEFAULT 'admin',
            timestamp TEXT NOT NULL,
            user TEXT NOT NULL,
            action TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS admin_workspaces (
            admin_owner TEXT PRIMARY KEY,
            event_title TEXT DEFAULT 'WELCOME TO THE EVENT',
            active_file TEXT DEFAULT '',
            user_name TEXT DEFAULT 'Admin User',
            user_role TEXT DEFAULT 'Event Manager',
            user_pic TEXT DEFAULT ''
        );
    """)

    ensure_column(conn, "guests", "admin_owner", "TEXT DEFAULT 'admin'")
    ensure_column(conn, "system_users", "admin_owner", "TEXT DEFAULT 'admin'")
    ensure_column(conn, "activity_logs", "admin_owner", "TEXT DEFAULT 'admin'")

    existing_admin = conn.execute(
        "SELECT id FROM system_users WHERE LOWER(username) = 'admin'"
    ).fetchone()
    if not existing_admin:
        default_hash = bcrypt.hashpw(b"admin123", bcrypt.gensalt(10)).decode("utf-8")
        conn.execute(
            "INSERT INTO system_users (username, password, role, admin_owner, created_at) VALUES (?, ?, ?, ?, ?)",
            ("admin", default_hash, "admin", "admin", get_philippine_time())
        )

    ensure_admin_workspace(conn, "admin")
    conn.commit()
    conn.close()


init_db()


# ==========================================
# TENANT / WORKSPACE RESOLUTION HELPERS
# ==========================================
def resolve_workspace_owner(conn):
    owner_param = request.args.get("owner")
    if owner_param:
        return owner_param.strip()

    data = request.get_json(silent=True) or {}
    if data.get("owner"):
        return str(data["owner"]).strip()

    req_username = (request.headers.get("x-username") or "").strip()
    if req_username:
        user_row = conn.execute(
            "SELECT username, role, admin_owner FROM system_users WHERE LOWER(username) = LOWER(?)",
            (req_username,)
        ).fetchone()
        if user_row:
            return user_row["username"] if user_row["role"] == "admin" else (user_row["admin_owner"] or "admin")

    return "admin"


def is_admin_request(conn):
    req_username = (request.headers.get("x-username") or "").strip()
    if req_username:
        user_row = conn.execute(
            "SELECT role FROM system_users WHERE LOWER(username) = LOWER(?)",
            (req_username,)
        ).fetchone()
        if user_row:
            return user_row["role"] == "admin"
    return (request.headers.get("x-user-role") or "").lower() == "admin"


def log_activity(conn, owner, user, action):
    try:
        conn.execute(
            "INSERT INTO activity_logs (admin_owner, timestamp, user, action) VALUES (?, ?, ?, ?)",
            (owner or "admin", get_philippine_time(), user or "System", action)
        )
    except Exception as e:
        print("Activity log error:", e)


def trigger_realtime_updates(owner):
    socketio.emit("guestListReload", {"owner": owner})
    socketio.emit("tableOccupationUpdated", {"owner": owner})
    socketio.emit("dashboardMetricsUpdated", {"owner": owner})


def get_local_network_url(port, owner):
    owner_query = f"?owner={owner}" if owner else ""
    render_url = os.environ.get("RENDER_EXTERNAL_URL")
    if render_url:
        return f"{render_url}/register.html{owner_query}"
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        local_ip = s.getsockname()[0]
        s.close()
        return f"http://{local_ip}:{port}/register.html{owner_query}"
    except Exception:
        return f"{request.host_url.rstrip('/')}/register.html{owner_query}"


# ==========================================
# HTML & UPLOADS ROUTES (ROOT DIRECTORY)
# ==========================================
@app.route("/")
def root_page():
    for fname in ["Login.html", "login.html"]:
        if os.path.exists(os.path.join(BASE_DIR, fname)):
            return send_from_directory(BASE_DIR, fname)
    return redirect("/Login.html")


@app.route("/login")
@app.route("/login.html")
@app.route("/Login.html")
def login_page():
    for fname in ["Login.html", "login.html"]:
        if os.path.exists(os.path.join(BASE_DIR, fname)):
            return send_from_directory(BASE_DIR, fname)
    return "Login.html not found", 404


@app.route("/register")
@app.route("/register.html")
def register_page():
    if os.path.exists(os.path.join(BASE_DIR, "register.html")):
        return send_from_directory(BASE_DIR, "register.html")
    return "register.html not found", 404


@app.route("/registration.html")
def registration_page():
    if os.path.exists(os.path.join(BASE_DIR, "registration.html")):
        return send_from_directory(BASE_DIR, "registration.html")
    return redirect("/register.html")


@app.route("/uploads/<path:filename>")
def serve_uploads(filename):
    return send_from_directory(UPLOAD_DIR, filename)


# ==========================================
# SYSTEM USER & EMPLOYEE ACCOUNT MANAGEMENT
# ==========================================
@app.route("/api/auth/register-admin", methods=["POST"])
def register_admin():
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""

    if not username or not password:
        return jsonify({"success": False, "error": "Username and password are required."}), 400
    if len(username) < 3:
        return jsonify({"success": False, "error": "Username must be at least 3 characters."}), 400
    if username.lower() == "admin":
        return jsonify({"success": False, "error": 'Username "admin" is already taken.'}), 400
    if len(password) < 6:
        return jsonify({"success": False, "error": "Password must be at least 6 characters."}), 400

    conn = get_db()
    try:
        existing = conn.execute("SELECT id FROM system_users WHERE LOWER(username) = LOWER(?)", (username,)).fetchone()
        if existing:
            return jsonify({"success": False, "error": "Username already exists. Please choose another."}), 400

        hashed = bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt(10)).decode("utf-8")
        conn.execute(
            "INSERT INTO system_users (username, password, role, admin_owner, created_at) VALUES (?, ?, 'admin', ?, ?)",
            (username, hashed, username, get_philippine_time())
        )
        ensure_admin_workspace(conn, username)
        log_activity(conn, username, username, f"Created brand-new Admin workspace: {username}")
        conn.commit()
        return jsonify({"success": True, "message": f"New Admin account '{username}' created!"})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500
    finally:
        conn.close()


@app.route("/api/admin/users", methods=["GET"])
def list_admin_users():
    conn = get_db()
    try:
        if not is_admin_request(conn):
            return jsonify({"success": False, "error": "Unauthorized. Admin access required."}), 403
        owner = resolve_workspace_owner(conn)
        rows = conn.execute(
            """
            SELECT id, username, role, created_at
            FROM system_users
            WHERE LOWER(admin_owner) = LOWER(?)
              AND LOWER(username) != LOWER(?)
              AND LOWER(username) != 'admin'
            ORDER BY id DESC
            """,
            (owner, owner)
        ).fetchall()
        return jsonify({"success": True, "users": [dict(r) for r in rows]})
    finally:
        conn.close()


@app.route("/api/auth/register", methods=["POST"])
def create_employee():
    conn = get_db()
    try:
        if not is_admin_request(conn):
            return jsonify({"success": False, "error": "Unauthorized. Only Admins can create employee accounts."}), 403
        owner = resolve_workspace_owner(conn)
        data = request.get_json(silent=True) or {}
        username = (data.get("username") or "").strip()
        password = data.get("password") or ""
        role = "admin" if str(data.get("role") or "").lower() == "admin" else "user"

        if not username or not password:
            return jsonify({"success": False, "error": "Username and password are required."}), 400
        if username.lower() == "admin":
            return jsonify({"success": False, "error": "Username is reserved."}), 400

        existing = conn.execute("SELECT id FROM system_users WHERE LOWER(username) = LOWER(?)", (username,)).fetchone()
        if existing:
            return jsonify({"success": False, "error": "Username already exists."}), 400

        hashed = bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt(10)).decode("utf-8")
        conn.execute(
            "INSERT INTO system_users (username, password, role, admin_owner, created_at) VALUES (?, ?, ?, ?, ?)",
            (username, hashed, role, owner, get_philippine_time())
        )
        log_activity(conn, owner, owner, f"Created {role} account: {username}")
        conn.commit()
        return jsonify({"success": True, "message": f"{role.upper()} account '{username}' created successfully!"})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500
    finally:
        conn.close()


@app.route("/api/admin/users/<int:user_id>", methods=["PUT"])
def update_employee(user_id):
    conn = get_db()
    try:
        if not is_admin_request(conn):
            return jsonify({"success": False, "error": "Unauthorized. Admin access required."}), 403
        owner = resolve_workspace_owner(conn)
        data = request.get_json(silent=True) or {}
        password = (data.get("password") or "").strip()
        role = data.get("role")

        target = conn.execute(
            "SELECT id, username, role FROM system_users WHERE id = ? AND LOWER(admin_owner) = LOWER(?)",
            (user_id, owner)
        ).fetchone()
        if not target:
            return jsonify({"success": False, "error": "Account not found in your workspace."}), 404

        new_role = "admin" if target["username"].lower() == owner.lower() else (
            "admin" if str(role or target["role"]).lower() == "admin" else "user"
        )

        if password:
            if len(password) < 6:
                return jsonify({"success": False, "error": "Password must be at least 6 characters."}), 400
            hashed = bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt(10)).decode("utf-8")
            conn.execute("UPDATE system_users SET password = ?, role = ? WHERE id = ?", (hashed, new_role, user_id))
            log_activity(conn, owner, owner, f"Updated password and role ({new_role}) for account: {target['username']}")
        else:
            conn.execute("UPDATE system_users SET role = ? WHERE id = ?", (new_role, user_id))
            log_activity(conn, owner, owner, f"Updated role ({new_role}) for account: {target['username']}")

        conn.commit()
        return jsonify({"success": True, "message": f"Account '{target['username']}' updated successfully!"})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500
    finally:
        conn.close()


@app.route("/api/admin/users/<int:user_id>", methods=["DELETE"])
def delete_employee(user_id):
    conn = get_db()
    try:
        if not is_admin_request(conn):
            return jsonify({"success": False, "error": "Unauthorized. Admin access required."}), 403
        owner = resolve_workspace_owner(conn)
        target = conn.execute(
            "SELECT username FROM system_users WHERE id = ? AND LOWER(admin_owner) = LOWER(?)",
            (user_id, owner)
        ).fetchone()
        if not target:
            return jsonify({"success": False, "error": "Account not found in your workspace."}), 404
        if target["username"].lower() in (owner.lower(), "admin"):
            return jsonify({"success": False, "error": "Cannot delete your own primary Admin account."}), 400

        conn.execute("DELETE FROM system_users WHERE id = ?", (user_id,))
        log_activity(conn, owner, owner, f"Deleted account: {target['username']}")
        conn.commit()
        return jsonify({"success": True})
    finally:
        conn.close()


@app.route("/api/login", methods=["POST"])
def api_login():
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""

    if not username or not password:
        return jsonify({"success": False, "error": "Username and password are required."}), 400

    conn = get_db()
    try:
        user = conn.execute("SELECT * FROM system_users WHERE LOWER(username) = LOWER(?)", (username,)).fetchone()
        if not user or not bcrypt.checkpw(password.encode("utf-8"), user["password"].encode("utf-8")):
            return jsonify({"success": False, "error": "Invalid username or password."}), 401

        owner = user["username"] if user["role"] == "admin" else (user["admin_owner"] or "admin")
        ensure_admin_workspace(conn, owner)
        log_activity(conn, owner, user["username"], f"Logged in ({user['role']})")
        conn.commit()

        return jsonify({
            "success": True,
            "role": user["role"],
            "username": user["username"],
            "adminOwner": owner
        })
    finally:
        conn.close()


@app.route("/api/logout", methods=["POST"])
def api_logout():
    data = request.get_json(silent=True) or {}
    username = data.get("username") or "User"
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        log_activity(conn, owner, username, "Logged out of the system")
        conn.commit()
        return jsonify({"success": True})
    finally:
        conn.close()


@app.route("/api/admin/logs", methods=["GET"])
def get_admin_logs():
    conn = get_db()
    try:
        if not is_admin_request(conn):
            return jsonify({"error": "Unauthorized. Admin access required."}), 403
        owner = resolve_workspace_owner(conn)
        rows = conn.execute(
            "SELECT * FROM activity_logs WHERE LOWER(admin_owner) = LOWER(?) ORDER BY id DESC LIMIT 200",
            (owner,)
        ).fetchall()
        return jsonify({"logs": [dict(r) for r in rows]})
    finally:
        conn.close()


# ==========================================
# PH TIME, EVENT INFO, QR & PROFILE
# ==========================================
@app.route("/api/ph-time", methods=["GET"])
def ph_time():
    now = datetime.now(PH_TZ)
    date_str = now.strftime("%a, %b %d, %Y")
    time_str = now.strftime("%I:%M:%S %p")
    return jsonify({
        "success": True,
        "iso": now.isoformat(),
        "date": date_str,
        "time": time_str,
        "full": f"{date_str} • {time_str} PST"
    })


@app.route("/api/event-info", methods=["GET"])
def event_info():
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        ensure_admin_workspace(conn, owner)
        conn.commit()
        cfg = conn.execute("SELECT * FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)", (owner,)).fetchone()
        return jsonify({
            "success": True,
            "event_title": cfg["event_title"] if cfg else "WELCOME TO THE EVENT",
            "active_file": cfg["active_file"] if cfg else ""
        })
    finally:
        conn.close()


@app.route("/api/update-event-title", methods=["POST"])
def update_event_title():
    data = request.get_json(silent=True) or {}
    new_title = (data.get("title") or "").strip()
    if not new_title:
        return jsonify({"success": False, "error": "Title required."}), 400

    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        ensure_admin_workspace(conn, owner)
        cfg = conn.execute("SELECT * FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)", (owner,)).fetchone()
        old_title = cfg["event_title"] if cfg else "WELCOME TO THE EVENT"
        conn.execute("UPDATE admin_workspaces SET event_title = ? WHERE LOWER(admin_owner) = LOWER(?)", (new_title, owner))
        log_activity(conn, owner, owner, f"Changed event title from '{old_title}' to '{new_title}'")
        conn.commit()
        trigger_realtime_updates(owner)
        return jsonify({"success": True, "event_title": new_title})
    finally:
        conn.close()


@app.route("/api/event-qrcode", methods=["GET"])
def event_qrcode():
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        ensure_admin_workspace(conn, owner)
        conn.commit()
        cfg = conn.execute("SELECT * FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)", (owner,)).fetchone()
        port = int(os.environ.get("PORT", 3000))
        reg_url = get_local_network_url(port, owner)
        qr_url = f"https://api.qrserver.com/v1/create-qr-code/?size=300x300&margin=10&data={reg_url}"
        return jsonify({
            "success": True,
            "qrCode": qr_url,
            "registrationUrl": reg_url,
            "event_title": cfg["event_title"] if cfg else "WELCOME TO THE EVENT"
        })
    finally:
        conn.close()


@app.route("/api/public-link", methods=["GET"])
def public_link():
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        port = int(os.environ.get("PORT", 3000))
        network_url = get_local_network_url(port, owner)
        return jsonify({
            "success": True,
            "localUrl": f"http://localhost:{port}/register.html?owner={owner}",
            "networkUrl": network_url,
            "registrationUrl": network_url
        })
    finally:
        conn.close()


@app.route("/api/user-profile", methods=["GET", "POST"])
def user_profile():
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        ensure_admin_workspace(conn, owner)
        if request.method == "POST":
            data = request.get_json(silent=True) or {}
            cfg = conn.execute("SELECT * FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)", (owner,)).fetchone()
            updated_name = (data.get("name") or "").strip() or (cfg["user_name"] if cfg else owner)
            updated_role = (data.get("role") or "").strip() or (cfg["user_role"] if cfg else "Event Manager")
            conn.execute(
                "UPDATE admin_workspaces SET user_name = ?, user_role = ? WHERE LOWER(admin_owner) = LOWER(?)",
                (updated_name, updated_role, owner)
            )
            log_activity(conn, owner, owner, "Updated admin profile details")
            conn.commit()
            return jsonify({
                "success": True,
                "profile": {
                    "name": updated_name,
                    "role": updated_role,
                    "profile_pic": cfg["user_pic"] if cfg else ""
                }
            })

        conn.commit()
        cfg = conn.execute("SELECT * FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)", (owner,)).fetchone()
        return jsonify({
            "success": True,
            "profile": {
                "name": cfg["user_name"] if cfg else owner,
                "role": cfg["user_role"] if cfg else "Event Manager",
                "profile_pic": cfg["user_pic"] if cfg else ""
            }
        })
    finally:
        conn.close()


@app.route("/api/user-profile/upload", methods=["POST"])
def upload_profile_pic():
    if "file" not in request.files:
        return jsonify({"success": False, "error": "No file uploaded."}), 400
    f = request.files["file"]
    if not f.filename:
        return jsonify({"success": False, "error": "No file selected."}), 400

    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        ensure_admin_workspace(conn, owner)
        ext = os.path.splitext(f.filename)[1] or ".png"
        filename = f"profile-{int(datetime.now().timestamp() * 1000)}{ext}"
        f.save(os.path.join(UPLOAD_DIR, filename))
        pic_url = f"/uploads/{filename}"
        conn.execute("UPDATE admin_workspaces SET user_pic = ? WHERE LOWER(admin_owner) = LOWER(?)", (pic_url, owner))
        cfg = conn.execute("SELECT * FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)", (owner,)).fetchone()
        log_activity(conn, owner, owner, "Uploaded new profile picture")
        conn.commit()
        return jsonify({
            "success": True,
            "profile": {
                "name": cfg["user_name"] if cfg else owner,
                "role": cfg["user_role"] if cfg else "Event Manager",
                "profile_pic": pic_url
            }
        })
    finally:
        conn.close()


# ==========================================
# SOCKET.IO REAL-TIME CHECK-IN / UNCHECK-IN
# ==========================================
@socketio.on("checkIn")
def handle_socket_checkin(data):
    guest_id = data.get("id")
    check_in_str = get_philippine_time()
    conn = get_db()
    try:
        guest = conn.execute("SELECT admin_owner FROM guests WHERE id = ?", (guest_id,)).fetchone()
        cur = conn.execute("UPDATE guests SET status = 'Checked-In', check_in_time = ? WHERE id = ?", (check_in_str, guest_id))
        conn.commit()
        if cur.rowcount > 0:
            emit("guestUpdated", {"id": guest_id, "status": "Checked-In", "check_in_time": check_in_str}, broadcast=True)
            trigger_realtime_updates(guest["admin_owner"] if guest else "admin")
    finally:
        conn.close()


@socketio.on("uncheckIn")
def handle_socket_uncheckin(data):
    guest_id = data.get("id")
    conn = get_db()
    try:
        guest = conn.execute("SELECT admin_owner FROM guests WHERE id = ?", (guest_id,)).fetchone()
        cur = conn.execute("UPDATE guests SET status = 'Not Checked-In', check_in_time = NULL WHERE id = ?", (guest_id,))
        conn.commit()
        if cur.rowcount > 0:
            emit("guestUpdated", {"id": guest_id, "status": "Not Checked-In", "check_in_time": None}, broadcast=True)
            trigger_realtime_updates(guest["admin_owner"] if guest else "admin")
    finally:
        conn.close()


# ==========================================
# GUEST MANAGEMENT & SELF-REGISTRATION API
# ==========================================
@app.route("/api/register", methods=["POST"])
def api_self_register():
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    nickname = (data.get("nickname") or "").strip()
    if not name:
        return jsonify({"success": False, "error": "Pakilagay ang iyong pangalan."}), 400

    input_name = name.lower()
    clean_words = [w for w in re.sub(r"[^a-z0-9\s]", "", input_name).split() if w]
    check_in_str = get_philippine_time()

    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        all_guests = conn.execute(
            "SELECT * FROM guests WHERE LOWER(admin_owner) = LOWER(?) ORDER BY name ASC",
            (owner,)
        ).fetchall()

        matched = None
        for g in all_guests:
            db_lower = (g["name"] or "").lower()
            db_words = [w for w in re.sub(r"[^a-z0-9\s]", "", db_lower).split() if w]
            if db_lower == input_name:
                matched = g
                break
            matching_words = [w for w in clean_words if w in db_words]
            if len(clean_words) >= 2 and len(matching_words) >= 2:
                matched = g
                break
            if len(clean_words) == 1 and clean_words[0] in db_words:
                matched = g
                break

        if matched:
            conn.execute("UPDATE guests SET status = 'Checked-In', check_in_time = ? WHERE id = ?", (check_in_str, matched["id"]))
            if nickname:
                conn.execute("UPDATE guests SET nickname = ? WHERE id = ?", (nickname, matched["id"]))
            log_activity(conn, owner, "Guest Self-Check-in", f"Guest checked in: {matched['name']}")
            conn.commit()
            trigger_realtime_updates(owner)
            guest_dict = dict(matched)
            guest_dict["status"] = "Checked-In"
            guest_dict["check_in_time"] = check_in_str
            return jsonify({
                "success": True,
                "message": f"Thank you for registering, {matched['name']}!",
                "table_no": matched["seat_plan"] or "Unassigned",
                "is_existing": True,
                "guest": guest_dict
            })

        category = data.get("category") or "Walk-in Guest"
        seat_plan = data.get("seat_plan") or "Unassigned"
        cur = conn.execute(
            """
            INSERT INTO guests (admin_owner, name, nickname, category, seat_plan, status, check_in_time)
            VALUES (?, ?, ?, ?, ?, 'Checked-In', ?)
            """,
            (owner, name, nickname, category, seat_plan, check_in_str)
        )
        log_activity(conn, owner, "Guest Self-Check-in", f"New walk-in registered: {name}")
        conn.commit()
        trigger_realtime_updates(owner)
        return jsonify({
            "success": True,
            "message": f"Thank you for registering, {name}! Welcome to the event.",
            "table_no": seat_plan,
            "is_existing": False,
            "id": cur.lastrowid
        })
    finally:
        conn.close()


@app.route("/api/dashboard-summary", methods=["GET"])
def dashboard_summary():
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        row = conn.execute(
            """
            SELECT
                COUNT(*) AS total_guests,
                SUM(CASE WHEN status = 'Checked-In' THEN 1 ELSE 0 END) AS checked_in,
                SUM(CASE WHEN status = 'Not Checked-In' OR status IS NULL THEN 1 ELSE 0 END) AS not_checked_in,
                SUM(CASE WHEN category = 'VIP' THEN 1 ELSE 0 END) AS vip_count
            FROM guests
            WHERE LOWER(admin_owner) = LOWER(?)
            """,
            (owner,)
        ).fetchone()
        return jsonify({
            "total_guests": (row["total_guests"] or 0) if row else 0,
            "checked_in": (row["checked_in"] or 0) if row else 0,
            "not_checked_in": (row["not_checked_in"] or 0) if row else 0,
            "vip_count": (row["vip_count"] or 0) if row else 0
        })
    finally:
        conn.close()


@app.route("/api/guests", methods=["GET", "POST"])
def guests_collection():
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        if request.method == "POST":
            actor = request.headers.get("x-username") or "Staff"
            data = request.get_json(silent=True) or {}
            name = (data.get("name") or "").strip()
            if not name:
                return jsonify({"error": "Name is required."}), 400
            cur = conn.execute(
                "INSERT INTO guests (admin_owner, name, nickname, category, seat_plan) VALUES (?, ?, ?, ?, ?)",
                (owner, name, data.get("nickname") or "", data.get("category") or "Guest", data.get("seat_plan") or "Unassigned")
            )
            log_activity(conn, owner, actor, f"Added guest manually: {name}")
            conn.commit()
            trigger_realtime_updates(owner)
            return jsonify({"success": True, "id": cur.lastrowid})

        rows = conn.execute(
            "SELECT * FROM guests WHERE LOWER(admin_owner) = LOWER(?) ORDER BY name ASC",
            (owner,)
        ).fetchall()
        return jsonify({"guests": [dict(r) for r in rows]})
    finally:
        conn.close()


@app.route("/api/guests/batch-checkin", methods=["POST"])
def batch_checkin():
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        actor = request.headers.get("x-username") or "Staff"
        data = request.get_json(silent=True) or {}
        ids = data.get("ids") or []
        status = data.get("status")
        if not isinstance(ids, list) or len(ids) == 0:
            return jsonify({"error": "Invalid or empty IDs array."}), 400

        is_check_in = status != "Not Checked-In"
        check_in_str = get_philippine_time() if is_check_in else None
        status_label = "Checked-In" if is_check_in else "Not Checked-In"
        placeholders = ",".join(["?"] * len(ids))

        cur = conn.execute(
            f"UPDATE guests SET status = ?, check_in_time = ? WHERE LOWER(admin_owner) = LOWER(?) AND id IN ({placeholders})",
            [status_label, check_in_str, owner, *ids]
        )
        log_activity(conn, owner, actor, f"Batch updated {len(ids)} guest(s) to {status_label}")
        conn.commit()
        trigger_realtime_updates(owner)
        return jsonify({"success": True, "updatedCount": cur.rowcount})
    finally:
        conn.close()


@app.route("/api/guests/<int:guest_id>", methods=["PUT", "DELETE"])
def single_guest(guest_id):
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        if request.method == "PUT":
            actor = request.headers.get("x-username") or "Staff"
            data = request.get_json(silent=True) or {}
            conn.execute(
                "UPDATE guests SET name = ?, nickname = ?, category = ?, seat_plan = ? WHERE id = ? AND LOWER(admin_owner) = LOWER(?)",
                (data.get("name"), data.get("nickname"), data.get("category"), data.get("seat_plan"), guest_id, owner)
            )
            log_activity(conn, owner, actor, f"Updated guest details: {data.get('name')}")
            conn.commit()
            trigger_realtime_updates(owner)
            return jsonify({"success": True})

        if not is_admin_request(conn):
            return jsonify({"error": "Unauthorized. Admin access required."}), 403
        conn.execute("DELETE FROM guests WHERE id = ? AND LOWER(admin_owner) = LOWER(?)", (guest_id, owner))
        log_activity(conn, owner, owner, f"Deleted guest ID: {guest_id}")
        conn.commit()
        trigger_realtime_updates(owner)
        return jsonify({"success": True})
    finally:
        conn.close()


@app.route("/api/guests/all", methods=["DELETE"])
def delete_all_guests():
    conn = get_db()
    try:
        if not is_admin_request(conn):
            return jsonify({"error": "Unauthorized. Admin access required."}), 403
        owner = resolve_workspace_owner(conn)
        conn.execute("DELETE FROM guests WHERE LOWER(admin_owner) = LOWER(?)", (owner,))
        log_activity(conn, owner, owner, "Cleared all guest records")
        conn.commit()
        trigger_realtime_updates(owner)
        return jsonify({"success": True, "message": "All guest records cleared."})
    finally:
        conn.close()


@app.route("/api/table-occupation", methods=["GET"])
def table_occupation():
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        rows = conn.execute(
            """
            SELECT
                seat_plan AS table_name,
                COUNT(*) AS total_guests,
                SUM(CASE WHEN status = 'Checked-In' THEN 1 ELSE 0 END) AS checked_in_count
            FROM guests
            WHERE LOWER(admin_owner) = LOWER(?)
            GROUP BY seat_plan
            ORDER BY seat_plan ASC
            """,
            (owner,)
        ).fetchall()
        return jsonify({"tables": [dict(r) for r in rows]})
    finally:
        conn.close()


@app.route("/api/table-guests/<path:table_name>", methods=["GET"])
def table_guests(table_name):
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        rows = conn.execute(
            "SELECT * FROM guests WHERE LOWER(admin_owner) = LOWER(?) AND seat_plan = ? ORDER BY name ASC",
            (owner, table_name)
        ).fetchall()
        return jsonify({"table_name": table_name, "guests": [dict(r) for r in rows]})
    finally:
        conn.close()


# ==========================================
# EXCEL IMPORT / RECENT FILES / EXPORT
# ==========================================
def parse_excel_bytes(file_bytes):
    wb = openpyxl.load_workbook(BytesIO(file_bytes), data_only=True)
    ws = wb.active
    rows = list(ws.iter_rows(values_only=True))
    if not rows:
        return []

    headers = [str(h or "").strip() for h in rows[0]]
    name_idx = next((i for i, h in enumerate(headers) if any(k in h.lower() for k in ("name (surname", "name", "guest"))), None)
    nick_idx = next((i for i, h in enumerate(headers) if any(k in h.lower() for k in ("name tag", "nickname", "alias"))), None)
    table_idx = next((i for i, h in enumerate(headers) if any(k in h.lower() for k in ("table no", "table", "seat"))), None)
    vip_idx = next((i for i, h in enumerate(headers) if any(k in h.lower() for k in ("vip", "category"))), None)

    guests = []
    for row in rows[1:]:
        guest_name = str(row[name_idx]).strip() if name_idx is not None and row[name_idx] is not None else ""
        if not guest_name or "total" in guest_name.lower():
            continue
        nickname = str(row[nick_idx]).strip() if nick_idx is not None and row[nick_idx] is not None else ""
        raw_table = str(row[table_idx]).strip() if table_idx is not None and row[table_idx] is not None else "Unassigned"
        vip_val = str(row[vip_idx]).strip().lower() if vip_idx is not None and row[vip_idx] is not None else ""
        is_vip = vip_val in ("1", "true", "vip") or "vip" in raw_table.upper()
        guests.append({
            "name": guest_name,
            "nickname": nickname,
            "category": "VIP" if is_vip else "Guest",
            "seat_plan": raw_table or "Unassigned"
        })
    return guests


@app.route("/api/import", methods=["POST"])
def import_excel():
    conn = get_db()
    try:
        if not is_admin_request(conn):
            return jsonify({"error": "Unauthorized. Admin access required."}), 403
        owner = resolve_workspace_owner(conn)
        if "file" not in request.files:
            return jsonify({"error": "File upload failed."}), 400
        f = request.files["file"]
        raw_bytes = f.read()
        imported = parse_excel_bytes(raw_bytes)
        if not imported:
            return jsonify({"error": "No valid guests found in the file."}), 400

        conn.execute("DELETE FROM guests WHERE LOWER(admin_owner) = LOWER(?)", (owner,))
        for g in imported:
            conn.execute(
                "INSERT INTO guests (admin_owner, name, nickname, category, seat_plan) VALUES (?, ?, ?, ?, ?)",
                (owner, g["name"], g["nickname"], g["category"], g["seat_plan"])
            )

        base, ext = os.path.splitext(secure_filename(f.filename or "guests.xlsx"))
        saved_name = f"{owner}__{base}-{int(datetime.now().timestamp())}{ext or '.xlsx'}"
        with open(os.path.join(UPLOAD_DIR, saved_name), "wb") as out:
            out.write(raw_bytes)

        conn.execute("UPDATE admin_workspaces SET active_file = ? WHERE LOWER(admin_owner) = LOWER(?)", (saved_name, owner))
        log_activity(conn, owner, owner, f"Imported {len(imported)} guests from {f.filename}")
        conn.commit()
        trigger_realtime_updates(owner)
        return jsonify({"success": True, "count": len(imported), "activeFile": saved_name})
    except Exception as e:
        return jsonify({"error": f"Failed to process Excel file: {e}"}), 500
    finally:
        conn.close()


@app.route("/api/recent-files", methods=["GET"])
def recent_files():
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        prefix = f"{owner.lower()}__"
        files = []
        for fname in os.listdir(UPLOAD_DIR):
            fpath = os.path.join(UPLOAD_DIR, fname)
            if not os.path.isfile(fpath) or fname.startswith("."):
                continue
            if not fname.lower().endswith((".xlsx", ".xls", ".csv")):
                continue
            if owner.lower() == "admin":
                if fname.lower().startswith(prefix) or "__" not in fname:
                    files.append((fname, os.path.getmtime(fpath)))
            elif fname.lower().startswith(prefix):
                files.append((fname, os.path.getmtime(fpath)))
        files.sort(key=lambda x: x[1], reverse=True)
        return jsonify({"files": [f[0] for f in files]})
    finally:
        conn.close()


@app.route("/api/load-file", methods=["POST"])
def load_file():
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        data = request.get_json(silent=True) or {}
        fname = request.args.get("name") or data.get("fileName")
        if not fname:
            return jsonify({"error": "Filename is required."}), 400
        safe_name = os.path.basename(fname)
        fpath = os.path.join(UPLOAD_DIR, safe_name)
        if not os.path.exists(fpath):
            return jsonify({"error": "File not found on server."}), 404

        with open(fpath, "rb") as fp:
            imported = parse_excel_bytes(fp.read())

        conn.execute("DELETE FROM guests WHERE LOWER(admin_owner) = LOWER(?)", (owner,))
        for g in imported:
            conn.execute(
                "INSERT INTO guests (admin_owner, name, nickname, category, seat_plan) VALUES (?, ?, ?, ?, ?)",
                (owner, g["name"], g["nickname"], g["category"], g["seat_plan"])
            )
        conn.execute("UPDATE admin_workspaces SET active_file = ? WHERE LOWER(admin_owner) = LOWER(?)", (safe_name, owner))
        log_activity(conn, owner, owner, f"Loaded file: {safe_name}")
        conn.commit()
        trigger_realtime_updates(owner)
        return jsonify({"success": True, "count": len(imported), "activeFile": safe_name})
    finally:
        conn.close()


@app.route("/api/recent-files/<path:file_name>", methods=["DELETE"])
def delete_recent_file(file_name):
    conn = get_db()
    try:
        if not is_admin_request(conn):
            return jsonify({"error": "Unauthorized. Admin access required."}), 403
        owner = resolve_workspace_owner(conn)
        safe_name = os.path.basename(file_name)
        fpath = os.path.join(UPLOAD_DIR, safe_name)
        if os.path.exists(fpath):
            os.remove(fpath)
        conn.execute("DELETE FROM guests WHERE LOWER(admin_owner) = LOWER(?)", (owner,))
        conn.execute("UPDATE admin_workspaces SET active_file = '' WHERE LOWER(admin_owner) = LOWER(?)", (owner,))
        log_activity(conn, owner, owner, f"Deleted file and cleared records: {safe_name}")
        conn.commit()
        trigger_realtime_updates(owner)
        return jsonify({"success": True, "message": f"File {safe_name} and associated guest records cleared."})
    finally:
        conn.close()


@app.route("/api/export", methods=["GET"])
def export_guests():
    conn = get_db()
    try:
        owner = resolve_workspace_owner(conn)
        fmt = (request.args.get("format") or "excel").lower()
        rows = conn.execute(
            "SELECT * FROM guests WHERE LOWER(admin_owner) = LOWER(?) ORDER BY name ASC",
            (owner,)
        ).fetchall()
        log_activity(conn, owner, owner, f"Exported guest list ({fmt.upper()})")
        conn.commit()

        if fmt in ("docs", "doc", "word"):
            doc = Document()
            doc.add_heading("Events Management - Guest List", 0)
            table = doc.add_table(rows=1, cols=6)
            hdr = table.rows[0].cells
            hdr[0].text = "Name"
            hdr[1].text = "Nickname"
            hdr[2].text = "Category"
            hdr[3].text = "Table"
            hdr[4].text = "Status"
            hdr[5].text = "Check-In Time"

            for r in rows:
                row = table.add_row().cells
                row[0].text = r["name"] or ""
                row[1].text = r["nickname"] or "-"
                row[2].text = r["category"] or "Guest"
                row[3].text = r["seat_plan"] or "Unassigned"
                row[4].text = r["status"] or "Not Checked-In"
                row[5].text = r["check_in_time"] or "-"

            buf = BytesIO()
            doc.save(buf)
            buf.seek(0)
            return send_file(
                buf,
                as_attachment=True,
                download_name="Guest_List_Export.docx",
                mimetype="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            )

        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = "Attendee List"
        ws.append(["Name", "Nickname", "Category", "Table", "Status", "Check-In Time"])
        for r in rows:
            ws.append([
                r["name"] or "",
                r["nickname"] or "-",
                r["category"] or "Guest",
                r["seat_plan"] or "Unassigned",
                r["status"] or "Not Checked-In",
                r["check_in_time"] or "-"
            ])
        out = BytesIO()
        wb.save(out)
        out.seek(0)
        return send_file(
            out,
            mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            as_attachment=True,
            download_name="Guest_List_Export.xlsx"
        )
    finally:
        conn.close()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 3000))
    print(f"Python/Flask Server running on http://localhost:{port}")
    print(f"Public registration page: http://localhost:{port}/register.html")
    socketio.run(app, host="0.0.0.0", port=port, allow_unsafe_werkzeug=True)