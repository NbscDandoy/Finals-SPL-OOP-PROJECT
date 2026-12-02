import os
import io
import uuid
import qrcode
from datetime import datetime
from werkzeug.utils import secure_filename
from werkzeug.security import generate_password_hash, check_password_hash
from flask import Flask, request, jsonify, send_file, send_from_directory, redirect, session
from flask_sqlalchemy import SQLAlchemy
from flask_socketio import SocketIO, emit
import openpyxl
from docx import Document

# Allowed data file extensions for guest list management
ALLOWED_EXCEL_EXTENSIONS = {".xlsx", ".xls", ".csv"}

# Initialize Flask App (serving static assets directly from root directory)
app = Flask(__name__, static_folder=".", static_url_path="")
app.config["SECRET_KEY"] = "production-secret-key-change-me"
app.config["SQLALCHEMY_DATABASE_URI"] = "sqlite:///events_management.db"
app.config["SQLALCHEMY_TRACK_MODIFICATIONS"] = False
app.config["UPLOAD_FOLDER"] = os.path.join(os.getcwd(), "uploads")

os.makedirs(app.config["UPLOAD_FOLDER"], exist_ok=True)

# Admin Credentials
ADMIN_USERNAME = "admin"
ADMIN_PASSWORD = "admin123"

# Initialize Database and WebSockets
db = SQLAlchemy(app)
socketio = SocketIO(app, cors_allowed_origins="*")

# ==========================================
# DATABASE MODELS
# ==========================================

class Guest(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(150), nullable=False)
    nickname = db.Column(db.String(100), nullable=True)
    category = db.Column(db.String(50), default="Guest")
    seat_plan = db.Column(db.String(100), default="Unassigned")
    status = db.Column(db.String(50), default="Not Checked-In")
    check_in_time = db.Column(db.String(50), nullable=True)
    source_file = db.Column(db.String(255), nullable=True)

    def to_dict(self):
        return {
            "id": self.id,
            "name": self.name,
            "nickname": self.nickname or "",
            "category": self.category or "Guest",
            "seat_plan": self.seat_plan or "Unassigned",
            "status": self.status or "Not Checked-In",
            "check_in_time": self.check_in_time or "-",
            "source_file": self.source_file or ""
        }

class EventConfig(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    event_title = db.Column(db.String(255), default="WELCOME TO THE EVENT")
    active_file = db.Column(db.String(255), nullable=True)
    user_name = db.Column(db.String(100), default="Admin User")
    user_role = db.Column(db.String(100), default="Event Manager")
    user_pic = db.Column(db.String(255), nullable=True)

class ActivityLog(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    timestamp = db.Column(db.String(50), nullable=False)
    user = db.Column(db.String(100), nullable=False)
    action = db.Column(db.String(255), nullable=False)

    def to_dict(self):
        return {
            "id": self.id,
            "timestamp": self.timestamp,
            "user": self.user,
            "action": self.action
        }

class SystemUser(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(100), unique=True, nullable=False)
    password = db.Column(db.String(255), nullable=False)
    role = db.Column(db.String(50), nullable=False) # 'admin' or 'user'


with app.app_context():
    db.create_all()
    if not EventConfig.query.first():
        db.session.add(EventConfig())
        db.session.commit()

# ==========================================
# HELPER: ACTIVITY LOGGING
# ==========================================
def log_activity(user, action):
    now_str = datetime.now().strftime("%Y-%m-%d %I:%M:%S %p")
    new_log = ActivityLog(timestamp=now_str, user=user, action=action)
    db.session.add(new_log)
    db.session.commit()

# ==========================================
# WEBSOCKET BROADCAST HELPERS
# ==========================================

def broadcast_metrics():
    total_guests = Guest.query.count()
    checked_in = Guest.query.filter_by(status="Checked-In").count()
    not_checked_in = total_guests - checked_in
    socketio.emit("dashboardMetricsUpdated", {
        "total_guests": total_guests,
        "checked_in": checked_in,
        "not_checked_in": not_checked_in
    })

def broadcast_table_occupation():
    guests = Guest.query.all()
    tables_map = {}
    for g in guests:
        tbl = g.seat_plan or "Unassigned"
        if tbl not in tables_map:
            tables_map[tbl] = {"table_name": tbl, "total_guests": 0, "checked_in_count": 0}
        tables_map[tbl]["total_guests"] += 1
        if g.status == "Checked-In":
            tables_map[tbl]["checked_in_count"] += 1
    
    socketio.emit("tableOccupationUpdated", {"tables": list(tables_map.values())})

def trigger_global_updates():
    broadcast_metrics()
    broadcast_table_occupation()
    socketio.emit("guestListReload", {})

# ==========================================
# AUTHENTICATION & LOGIN ROUTES
# ==========================================

@app.route("/login.html")
@app.route("/Login.html")
@app.route("/Login_2.html")
def login_page():
    if os.path.exists("login.html"):
        return app.send_static_file("login.html")
    return app.send_static_file("Login.html")

@app.route("/registration.html")
def registration_page():
    return app.send_static_file("registration.html")

@app.route("/api/login", methods=["POST"])
def api_login():
    data = request.json or {}
    username = data.get("username", "").strip()
    password = data.get("password", "").strip()

    # Default hardcoded admin account
    if username == ADMIN_USERNAME and password == ADMIN_PASSWORD:
        session["is_admin"] = True
        session["username"] = "Admin"
        log_activity("Admin", "Logged in to the system")
        return jsonify({"success": True, "role": "admin"})
    
    # Check created accounts in Database
    db_user = SystemUser.query.filter_by(username=username).first()
    if db_user and check_password_hash(db_user.password, password):
        session["is_admin"] = (db_user.role == "admin")
        session["username"] = db_user.username
        log_activity(db_user.username, "Logged in to the system")
        return jsonify({"success": True, "role": db_user.role})

    return jsonify({"success": False, "error": "Invalid username or password"}), 401

@app.route("/api/auth/register", methods=["POST"])
def api_auth_register():
    data = request.json or {}
    username = data.get("username", "").strip()
    password = data.get("password", "").strip()
    role = data.get("role", "user").strip().lower()

    if role not in ("admin", "user"):
        role = "user"

    if not username or not password:
        return jsonify({"success": False, "error": "Username and password are required"}), 400

    if username.lower() == ADMIN_USERNAME.lower():
        return jsonify({"success": False, "error": "Username is reserved"}), 400

    try:
        existing_user = SystemUser.query.filter_by(username=username).first()
        if existing_user:
            return jsonify({"success": False, "error": "Username already exists"}), 400

        hashed_pw = generate_password_hash(password)
        new_user = SystemUser(username=username, password=hashed_pw, role=role)
        db.session.add(new_user)
        db.session.commit()

        log_activity("System", f"Created new {role} account: {username}")
        return jsonify({"success": True, "message": f"Account '{username}' created successfully!"})
    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": f"Database error: {str(e)}"}), 500

@app.route("/api/logout", methods=["POST"])
def api_logout():
    username = session.get("username", "Unknown User")
    log_activity(username, "Logged out of the system")
    session.pop("is_admin", None)
    session.pop("username", None)
    return jsonify({"success": True})

# ==========================================
# STATIC FILE SERVING FOR UPLOADS
# ==========================================

@app.route("/uploads/<path:filename>")
def serve_uploaded_file(filename):
    return send_from_directory(app.config["UPLOAD_FOLDER"], filename)

# ==========================================
# ROUTES & API ENDPOINTS
# ==========================================

@app.route("/")
def index():
    if session.get("is_admin") is None:
        return redirect("/login.html")
    return app.send_static_file("index.html")

@app.route("/register.html")
def register_page():
    # Public access for guests scanning QR codes
    return app.send_static_file("register.html")

@app.route("/api/admin/logs", methods=["GET"])
def get_activity_logs():
    if not session.get("is_admin"):
        return jsonify({"error": "Unauthorized"}), 403
    logs = ActivityLog.query.order_by(ActivityLog.id.desc()).all()
    return jsonify({"logs": [log.to_dict() for log in logs]})

@app.route("/api/guests", methods=["GET"])
def get_guests():
    guests = Guest.query.all()
    return jsonify({"guests": [g.to_dict() for g in guests]})

@app.route("/api/guests", methods=["POST"])
def add_guest():
    data = request.json or {}
    name = data.get("name", "").strip()
    if not name:
        return jsonify({"error": "Guest name is required"}), 400

    config = EventConfig.query.first()
    guest = Guest(
        name=name,
        nickname=data.get("nickname", "").strip(),
        category=data.get("category", "Guest"),
        seat_plan=data.get("seat_plan", "Unassigned"),
        status="Not Checked-In",
        source_file=config.active_file if config else ""
    )
    db.session.add(guest)
    db.session.commit()
    
    current_user = session.get("username", "System")
    log_activity(current_user, f"Added new guest manually: {name}")
    trigger_global_updates()
    return jsonify({"success": True, "guest": guest.to_dict()})

@app.route("/api/guests/<int:guest_id>", methods=["PUT"])
def update_guest(guest_id):
    guest = Guest.query.get_or_404(guest_id)
    data = request.json or {}
    old_name = guest.name

    if "name" in data: guest.name = data["name"].strip()
    if "nickname" in data: guest.nickname = data["nickname"].strip()
    if "category" in data: guest.category = data["category"].strip()
    if "seat_plan" in data: guest.seat_plan = data["seat_plan"].strip()

    db.session.commit()
    
    current_user = session.get("username", "System")
    log_activity(current_user, f"Updated details for guest: {old_name}")
    trigger_global_updates()
    return jsonify({"success": True, "guest": guest.to_dict()})

@app.route("/api/guests/<int:guest_id>", methods=["DELETE"])
def delete_guest(guest_id):
    guest = Guest.query.get_or_404(guest_id)
    guest_name = guest.name
    db.session.delete(guest)
    db.session.commit()
    
    current_user = session.get("username", "System")
    log_activity(current_user, f"Deleted guest: {guest_name}")
    trigger_global_updates()
    return jsonify({"success": True})

@app.route("/api/guests/batch-checkin", methods=["POST"])
def batch_checkin():
    data = request.json or {}
    ids = data.get("ids", [])
    new_status = data.get("status", "Checked-In")
    now_str = datetime.now().strftime("%Y-%m-%d %I:%M %p") if new_status == "Checked-In" else None

    guests = Guest.query.filter(Guest.id.in_(ids)).all()
    for g in guests:
        g.status = new_status
        g.check_in_time = now_str
        socketio.emit("guestUpdated", {"id": g.id, "status": g.status, "check_in_time": g.check_in_time})

    db.session.commit()
    
    current_user = session.get("username", "System")
    log_activity(current_user, f"Batch updated status to '{new_status}' for {len(ids)} guests")
    broadcast_metrics()
    broadcast_table_occupation()
    return jsonify({"success": True})

@app.route("/api/register", methods=["POST"])
def self_register():
    data = request.json or {}
    name = data.get("name", "").strip()
    nickname = data.get("nickname", "").strip()

    if not name:
        return jsonify({"success": False, "error": "Name is required"}), 400

    config = EventConfig.query.first()
    existing = Guest.query.filter(Guest.name.ilike(name)).first()
    now_str = datetime.now().strftime("%Y-%m-%d %I:%M %p")

    if existing:
        existing.status = "Checked-In"
        existing.check_in_time = now_str
        if nickname: existing.nickname = nickname
        db.session.commit()
        
        log_activity("Guest Self-Check-in", f"Guest self-checked-in: {name}")
        socketio.emit("guestUpdated", {"id": existing.id, "status": existing.status, "check_in_time": existing.check_in_time})
        trigger_global_updates()
        return jsonify({"success": True, "guest": existing.to_dict(), "table_no": existing.seat_plan or "Unassigned"})

    new_guest = Guest(
        name=name, nickname=nickname, category="Walk-in Guest",
        seat_plan="Unassigned", status="Checked-In", check_in_time=now_str,
        source_file=config.active_file if config else ""
    )
    db.session.add(new_guest)
    db.session.commit()

    log_activity("Guest Self-Check-in", f"New walk-in guest registered: {name}")
    socketio.emit("guestUpdated", {"id": new_guest.id, "status": new_guest.status, "check_in_time": new_guest.check_in_time})
    trigger_global_updates()
    return jsonify({"success": True, "guest": new_guest.to_dict(), "table_no": "Unassigned"})

@app.route("/api/table-occupation", methods=["GET"])
def get_table_occupation():
    guests = Guest.query.all()
    tables_map = {}
    for g in guests:
        tbl = g.seat_plan or "Unassigned"
        if tbl not in tables_map:
            tables_map[tbl] = {"table_name": tbl, "total_guests": 0, "checked_in_count": 0}
        tables_map[tbl]["total_guests"] += 1
        if g.status == "Checked-In": tables_map[tbl]["checked_in_count"] += 1

    return jsonify({"tables": list(tables_map.values())})

@app.route("/api/table-guests/<table_name>", methods=["GET"])
def get_table_guests(table_name):
    guests = Guest.query.filter_by(seat_plan=table_name).all()
    return jsonify({"guests": [g.to_dict() for g in guests]})

@app.route("/api/event-info", methods=["GET"])
def get_event_info():
    config = EventConfig.query.first()
    return jsonify({"success": True, "event_title": config.event_title if config else "WELCOME TO THE EVENT"})

@app.route("/api/update-event-title", methods=["POST"])
def update_event_title():
    data = request.json or {}
    new_title = data.get("title", "").strip()
    if not new_title: return jsonify({"success": False, "error": "Title required"}), 400

    config = EventConfig.query.first()
    old_title = config.event_title
    config.event_title = new_title
    db.session.commit()
    
    current_user = session.get("username", "System")
    log_activity(current_user, f"Changed event title from '{old_title}' to '{new_title}'")
    socketio.emit("guestListReload", {})
    return jsonify({"success": True, "event_title": config.event_title})

@app.route("/api/event-qrcode", methods=["GET"])
def get_event_qrcode():
    config = EventConfig.query.first()
    reg_url = request.host_url.rstrip("/") + "/register.html"

    qr = qrcode.QRCode(version=1, box_size=10, border=2)
    qr.add_data(reg_url)
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white")

    buffer = io.BytesIO()
    img.save(buffer, format="PNG")
    import base64
    qr_b64 = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("utf-8")

    return jsonify({"success": True, "qrCode": qr_b64, "event_title": config.event_title if config else "WELCOME TO THE EVENT"})

@app.route("/api/import", methods=["POST"])
def import_file():
    if not session.get("is_admin"):
        return jsonify({"error": "Unauthorized. Admin access required."}), 403

    if "file" not in request.files: return jsonify({"error": "No file uploaded"}), 400
    file = request.files["file"]
    if file.filename == "": return jsonify({"error": "Empty filename"}), 400

    saved_filename = f"{datetime.now().strftime('%Y%m%d%H%M%S')}-{secure_filename(file.filename)}"
    file_path = os.path.join(app.config["UPLOAD_FOLDER"], saved_filename)
    file.save(file_path)

    try:
        wb = openpyxl.load_workbook(file_path, data_only=True)
        sheet = wb.active
        headers = [str(cell.value or "").strip().lower() for cell in sheet[1]]

        name_idx = next((i for i, h in enumerate(headers) if "name" in h), 0)
        nickname_idx = next((i for i, h in enumerate(headers) if "nick" in h), None)
        category_idx = next((i for i, h in enumerate(headers) if "cat" in h or "type" in h), None)
        table_idx = next((i for i, h in enumerate(headers) if "table" in h or "seat" in h), None)

        imported_count = 0
        for row in sheet.iter_rows(min_row=2, values_only=True):
            if not row or not row[name_idx]: continue
            db.session.add(Guest(
                name=str(row[name_idx]).strip(),
                nickname=str(row[nickname_idx]).strip() if nickname_idx is not None and row[nickname_idx] else "",
                category=str(row[category_idx]).strip() if category_idx is not None and row[category_idx] else "Guest",
                seat_plan=str(row[table_idx]).strip() if table_idx is not None and row[table_idx] else "Unassigned",
                status="Not Checked-In",
                source_file=saved_filename
            ))
            imported_count += 1

        config = EventConfig.query.first()
        config.active_file = saved_filename
        db.session.commit()
        
        current_user = session.get("username", "System")
        log_activity(current_user, f"Imported {imported_count} guests from file: {file.filename}")
        trigger_global_updates()

        return jsonify({"success": True, "activeFile": saved_filename, "imported_count": imported_count, "event_title": config.event_title})
    except Exception as e:
        return jsonify({"error": f"Parsing failed: {str(e)}"}), 500

@app.route("/api/recent-files", methods=["GET"])
def get_recent_files():
    files = [
        f for f in os.listdir(app.config["UPLOAD_FOLDER"]) 
        if not f.startswith(".") and os.path.splitext(f)[1].lower() in ALLOWED_EXCEL_EXTENSIONS
    ]
    files.sort(reverse=True)
    return jsonify({"files": files})

@app.route("/api/load-file", methods=["POST"])
def load_file():
    data = request.json or {}
    config = EventConfig.query.first()
    config.active_file = data.get("fileName", "")
    db.session.commit()
    
    current_user = session.get("username", "System")
    log_activity(current_user, f"Switched active event file to: {config.active_file}")
    return jsonify({"success": True, "activeFile": config.active_file})

@app.route("/api/recent-files/<path:filename>", methods=["DELETE"])
def delete_recent_file(filename):
    if not session.get("is_admin"):
        return jsonify({"error": "Unauthorized. Admin access required."}), 403

    file_path = os.path.join(app.config["UPLOAD_FOLDER"], filename)
    if os.path.exists(file_path): os.remove(file_path)

    Guest.query.filter_by(source_file=filename).delete()
    config = EventConfig.query.first()
    if config and config.active_file == filename:
        remaining = [
            f for f in os.listdir(app.config["UPLOAD_FOLDER"]) 
            if not f.startswith(".") and os.path.splitext(f)[1].lower() in ALLOWED_EXCEL_EXTENSIONS
        ]
        config.active_file = remaining[0] if remaining else ""

    db.session.commit()
    
    current_user = session.get("username", "System")
    log_activity(current_user, f"Deleted file and associated guests: {filename}")
    trigger_global_updates()
    return jsonify({"success": True})

@app.route("/api/export", methods=["GET"])
def export_guests():
    fmt = request.args.get("format", "excel")
    guests = Guest.query.all()
    
    current_user = session.get("username", "System")
    log_activity(current_user, f"Exported guest list as {fmt.upper()}")

    if fmt == "docs":
        doc = Document()
        doc.add_heading("Guest List Export", 0)
        table = doc.add_table(rows=1, cols=6)
        hdr = table.rows[0].cells
        hdr[0].text, hdr[1].text, hdr[2].text, hdr[3].text, hdr[4].text, hdr[5].text = ("Name", "Nickname", "Category", "Table", "Status", "Time")

        for g in guests:
            row = table.add_row().cells
            row[0].text, row[1].text, row[2].text, row[3].text, row[4].text, row[5].text = (g.name, g.nickname or "-", g.category, g.seat_plan, g.status, g.check_in_time or "-")

        buf = io.BytesIO()
        doc.save(buf)
        buf.seek(0)
        return send_file(buf, as_attachment=True, download_name="Guest_List.docx", mimetype="application/vnd.openxmlformats-officedocument.wordprocessingml.document")

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["ID", "Name", "Nickname", "Category", "Table Number", "Status", "Check-In Time"])
    for g in guests:
        ws.append([g.id, g.name, g.nickname or "-", g.category, g.seat_plan, g.status, g.check_in_time or "-"])

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return send_file(buf, as_attachment=True, download_name="Guest_List.xlsx", mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")

@app.route("/api/user-profile", methods=["GET", "POST"])
def handle_user_profile():
    config = EventConfig.query.first()
    if request.method == "POST":
        data = request.json or {}
        if "name" in data: config.user_name = data["name"].strip()
        if "role" in data: config.user_role = data["role"].strip()
        db.session.commit()
        
        current_user = session.get("username", "System")
        log_activity(current_user, "Updated admin profile details")

    return jsonify({"success": True, "profile": {"name": config.user_name, "role": config.user_role, "profile_pic": config.user_pic}})

@app.route("/api/user-profile/upload", methods=["POST"])
def upload_user_profile_pic():
    if "file" not in request.files: return jsonify({"error": "No file uploaded"}), 400
    file = request.files["file"]
    filename = secure_filename(f"profile-{uuid.uuid4().hex[:8]}-{file.filename}")
    file_path = os.path.join(app.config["UPLOAD_FOLDER"], filename)
    file.save(file_path)

    config = EventConfig.query.first()
    config.user_pic = f"/uploads/{filename}"
    db.session.commit()
    
    current_user = session.get("username", "System")
    log_activity(current_user, "Uploaded new profile picture")
    return jsonify({"success": True, "profile": {"name": config.user_name, "role": config.user_role, "profile_pic": config.user_pic}})

# ==========================================
# SOCKET.IO EVENT HANDLERS
# ==========================================

@socketio.on("connect")
def handle_connect():
    broadcast_metrics()
    broadcast_table_occupation()

@socketio.on("checkIn")
def handle_socket_checkin(data):
    guest = Guest.query.get(data.get("id"))
    if guest:
        guest.status = "Checked-In"
        guest.check_in_time = datetime.now().strftime("%Y-%m-%d %I:%M %p")
        db.session.commit()
        socketio.emit("guestUpdated", {"id": guest.id, "status": guest.status, "check_in_time": guest.check_in_time})
        broadcast_metrics()
        broadcast_table_occupation()

@socketio.on("uncheckIn")
def handle_socket_uncheckin(data):
    guest = Guest.query.get(data.get("id"))
    if guest:
        guest.status = "Not Checked-In"
        guest.check_in_time = None
        db.session.commit()
        socketio.emit("guestUpdated", {"id": guest.id, "status": guest.status, "check_in_time": None})
        broadcast_metrics()
        broadcast_table_occupation()

if __name__ == "__main__":
    print("🚀 App running on http://127.0.0.1:5000 ...")
    socketio.run(app, host="0.0.0.0", port=5000, debug=True)