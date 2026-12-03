const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Database } = require('node-sqlite3-wasm');
const multer = require('multer');
const XLSX = require('xlsx');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const os = require('os');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

/* ==========================================
   HELPER FOR PHILIPPINE STANDARD TIME (PST)
   ========================================== */
function getPhilippineTime() {
    const now = new Date();
    const dateStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
    const timeStr = now.toLocaleTimeString('en-US', {
        timeZone: 'Asia/Manila',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
    });
    return `${dateStr} ${timeStr}`;
}

/* ==========================================
   MULTER CONFIGURATION
   ========================================== */
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 }
});

const profileStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname) || '.png';
        const uniqueId = Date.now() + '-' + Math.round(Math.random() * 1e6);
        cb(null, `profile-${uniqueId}${ext}`);
    }
});
const uploadProfilePic = multer({
    storage: profileStorage,
    limits: { fileSize: 5 * 1024 * 1024 }
});

app.use(express.json());
app.use('/uploads', express.static(uploadDir));

/* ==========================================
   DYNAMIC STATIC FILE SERVING
   ========================================== */
const possiblePublicPaths = [
    path.join(__dirname, '..', 'Frontend', 'public'),
    path.join(__dirname, 'public'),
    path.join(__dirname, '..', 'public'),
    __dirname
];

let publicPath = possiblePublicPaths.find(p => fs.existsSync(path.join(p, 'register.html')))
    || possiblePublicPaths.find(p => fs.existsSync(p))
    || possiblePublicPaths[0];

app.get('/', (req, res) => {
    const candidates = ['login.html', 'Login.html'];
    const found = candidates.map(f => path.join(publicPath, f)).find(p => fs.existsSync(p));
    if (found) return res.sendFile(found);
    return res.redirect('/Login.html');
});

app.use(express.static(publicPath));

/* ==========================================
   DATABASE INITIALIZATION & TENANT MIGRATIONS
   ========================================== */
const dbPath = path.join(__dirname, 'events.db');
const db = new Database(dbPath);

db.exec('PRAGMA journal_mode = WAL;');

db.exec(`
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
`);

// Auto-migrate existing tables if upgrading from older events.db
function ensureColumn(tableName, colName, colDef) {
    const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
    if (!cols.some(c => c.name === colName)) {
        db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef}`);
    }
}
ensureColumn('guests', 'admin_owner', "TEXT DEFAULT 'admin'");
ensureColumn('system_users', 'admin_owner', "TEXT DEFAULT 'admin'");
ensureColumn('activity_logs', 'admin_owner', "TEXT DEFAULT 'admin'");

function ensureAdminWorkspace(ownerUsername) {
    const owner = (ownerUsername || 'admin').trim();
    const existing = db.prepare('SELECT admin_owner FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)').get([owner]);
    if (!existing) {
        db.prepare(`
            INSERT INTO admin_workspaces (admin_owner, event_title, active_file, user_name, user_role, user_pic)
            VALUES (?, 'WELCOME TO THE EVENT', '', ?, 'Event Manager', '')
        `).run([owner, owner]);
    }
}

// Seed default admin account & workspace
const existingAdmin = db.prepare('SELECT id FROM system_users WHERE LOWER(username) = ?').get(['admin']);
if (!existingAdmin) {
    const defaultHash = bcrypt.hashSync('admin123', 10);
    db.prepare('INSERT INTO system_users (username, password, role, admin_owner, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(['admin', defaultHash, 'admin', 'admin', getPhilippineTime()]);
}
ensureAdminWorkspace('admin');

/* ==========================================
   TENANT / WORKSPACE RESOLUTION HELPER
   ========================================== */
function resolveWorkspaceOwner(req) {
    // 1. Explicit owner query param (used by public self-registration link ?owner=AdminName)
    if (req.query && req.query.owner) {
        return String(req.query.owner).trim();
    }
    if (req.body && req.body.owner) {
        return String(req.body.owner).trim();
    }

    // 2. Look up logged-in user in system_users via x-username header
    const reqUsername = (req.headers['x-username'] || '').trim();
    if (reqUsername) {
        const userRow = db.prepare('SELECT username, role, admin_owner FROM system_users WHERE LOWER(username) = LOWER(?)').get([reqUsername]);
        if (userRow) {
            return userRow.role === 'admin' ? userRow.username : (userRow.admin_owner || 'admin');
        }
    }

    return 'admin';
}

function isAdminRequest(req) {
    const reqUsername = (req.headers['x-username'] || '').trim();
    if (reqUsername) {
        const userRow = db.prepare('SELECT role FROM system_users WHERE LOWER(username) = LOWER(?)').get([reqUsername]);
        if (userRow) return userRow.role === 'admin';
    }
    const headerRole = (req.headers['x-user-role'] || '').toLowerCase();
    return headerRole === 'admin';
}

function logActivity(owner, user, action) {
    try {
        db.prepare('INSERT INTO activity_logs (admin_owner, timestamp, user, action) VALUES (?, ?, ?, ?)')
          .run([owner || 'admin', getPhilippineTime(), user || 'System', action]);
    } catch (err) {
        console.error('Activity log error:', err.message);
    }
}

function safeUnlink(filePath) {
    if (filePath && fs.existsSync(filePath)) {
        try {
            fs.unlinkSync(filePath);
        } catch (err) {
            console.error(`Failed to delete file ${filePath}:`, err.message);
        }
    }
}

function escapeHtml(text) {
    if (!text) return '';
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function isPathInsideDir(targetPath, parentDir) {
    const relative = path.relative(parentDir, targetPath);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function getLocalNetworkUrl(req, port, owner) {
    const ownerQuery = owner ? `?owner=${encodeURIComponent(owner)}` : '';
    if (process.env.RENDER_EXTERNAL_URL) {
        return `${process.env.RENDER_EXTERNAL_URL}/register.html${ownerQuery}`;
    }
    const forwardedHost = req.headers['x-forwarded-host'];
    const forwardedProto = req.headers['x-forwarded-proto'] || req.protocol;
    if (forwardedHost) {
        return `${forwardedProto}://${forwardedHost}/register.html${ownerQuery}`;
    }

    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                return `${req.protocol}://${iface.address}:${port}/register.html${ownerQuery}`;
            }
        }
    }
    return `${req.protocol}://${req.get('host')}/register.html${ownerQuery}`;
}

function parseAndInsertExcel(fileInput) {
    let workbook;
    if (Buffer.isBuffer(fileInput)) {
        workbook = XLSX.read(fileInput, { type: 'buffer' });
    } else if (typeof fileInput === 'string' && fs.existsSync(fileInput)) {
        workbook = XLSX.readFile(fileInput);
    } else {
        throw new Error('Invalid file payload provided.');
    }

    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];

    const rawRows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
    const importedGuests = [];

    rawRows.forEach(row => {
        const keys = Object.keys(row);
        const nameKey = keys.find(k => k.toLowerCase().includes('name (surname') || k.toLowerCase().includes('name') || k.toLowerCase().includes('guest'));
        const nicknameKey = keys.find(k => k.toLowerCase().includes('name tag') || k.toLowerCase().includes('nickname') || k.toLowerCase().includes('alias'));
        const tableKey = keys.find(k => k.toLowerCase().includes('table no') || k.toLowerCase().includes('table') || k.toLowerCase().includes('seat'));
        const vipKey = keys.find(k => k.toLowerCase().includes('vip') || k.toLowerCase().includes('category'));

        const guestName = row[nameKey] ? String(row[nameKey]).trim() : '';
        if (!guestName || guestName.toLowerCase().includes('total')) return;

        const nickname = row[nicknameKey] ? String(row[nicknameKey]).trim() : '';
        const rawTable = row[tableKey] ? String(row[tableKey]).trim() : 'Unassigned';

        const isVipMarked = row[vipKey] && (String(row[vipKey]) === '1' || String(row[vipKey]).toLowerCase() === 'true' || String(row[vipKey]).toLowerCase() === 'vip');
        const isVipTable = rawTable.toUpperCase().includes('VIP');

        const category = (isVipMarked || isVipTable) ? 'VIP' : 'Guest';

        importedGuests.push({
            name: guestName,
            nickname: nickname,
            category: category,
            seat_plan: rawTable
        });
    });

    return importedGuests;
}

function clearGuestsForOwner(owner) {
    db.prepare('DELETE FROM guests WHERE LOWER(admin_owner) = LOWER(?)').run([owner]);
}

function bulkInsertGuestsForOwner(owner, guests) {
    if (!guests || guests.length === 0) return;

    const stmt = db.prepare('INSERT INTO guests (admin_owner, name, nickname, category, seat_plan) VALUES (?, ?, ?, ?, ?)');
    db.exec('BEGIN TRANSACTION');
    try {
        for (const g of guests) {
            stmt.run([owner, g.name, g.nickname, g.category, g.seat_plan]);
        }
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}

function triggerRealtimeUpdates(owner) {
    io.emit('guestListReload', { owner });
    io.emit('tableOccupationUpdated', { owner });
    io.emit('dashboardMetricsUpdated', { owner });
}

/* ==========================================
   HTML PAGE ROUTES
   ========================================== */
app.get(['/login', '/login.html', '/Login.html'], (req, res) => {
    const candidates = ['login.html', 'Login.html'];
    const found = candidates.map(f => path.join(publicPath, f)).find(p => fs.existsSync(p));
    if (found) return res.sendFile(found);
    return res.status(404).send(`Login page not found in: ${publicPath}`);
});

app.get(['/register', '/register.html'], (req, res) => {
    const filePath = path.join(publicPath, 'register.html');
    if (fs.existsSync(filePath)) return res.sendFile(filePath);
    return res.status(404).send(`register.html not found in: ${publicPath}`);
});

/* ==========================================
   SYSTEM USER & EMPLOYEE ACCOUNT MANAGEMENT
   ========================================== */

// Public Self-Registration for creating a brand-new, isolated ADMIN workspace
app.post('/api/auth/register-admin', async (req, res) => {
    const { username, password } = req.body || {};

    if (!username || !password) {
        return res.status(400).json({ success: false, error: 'Username and password are required.' });
    }

    const cleanUsername = username.trim();
    if (cleanUsername.length < 3) {
        return res.status(400).json({ success: false, error: 'Username must be at least 3 characters.' });
    }
    if (cleanUsername.toLowerCase() === 'admin') {
        return res.status(400).json({ success: false, error: 'Username "admin" is already taken.' });
    }
    if (password.length < 6) {
        return res.status(400).json({ success: false, error: 'Password must be at least 6 characters.' });
    }

    try {
        const existingUser = db.prepare('SELECT id FROM system_users WHERE LOWER(username) = LOWER(?)').get([cleanUsername]);
        if (existingUser) {
            return res.status(400).json({ success: false, error: 'Username already exists. Please choose another.' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);
        // Set admin_owner = cleanUsername so this new Admin has their own isolated workspace!
        db.prepare('INSERT INTO system_users (username, password, role, admin_owner, created_at) VALUES (?, ?, ?, ?, ?)')
          .run([cleanUsername, hashedPassword, 'admin', cleanUsername, getPhilippineTime()]);

        ensureAdminWorkspace(cleanUsername);
        logActivity(cleanUsername, cleanUsername, `Created brand-new Admin workspace: ${cleanUsername}`);

        return res.json({ success: true, message: `New Admin account '${cleanUsername}' created!` });
    } catch (err) {
        console.error('Admin registration error:', err.message);
        return res.status(500).json({ success: false, error: 'Server error during admin registration.' });
    }
});

// List ONLY the Employee accounts created by the logged-in Admin (excludes the Admin themselves & other Admins)
app.get('/api/admin/users', (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ success: false, error: 'Unauthorized. Admin access required.' });
    }
    const owner = resolveWorkspaceOwner(req);
    try {
        const users = db.prepare(`
            SELECT id, username, role, created_at 
            FROM system_users 
            WHERE LOWER(admin_owner) = LOWER(?) 
              AND LOWER(username) != LOWER(?)
              AND LOWER(username) != 'admin'
            ORDER BY id DESC
        `).all([owner, owner]);
        return res.json({ success: true, users });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// Create unlimited Employee accounts under the logged-in Admin's workspace
app.post('/api/auth/register', async (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ success: false, error: 'Unauthorized. Only Admins can create employee accounts.' });
    }

    const owner = resolveWorkspaceOwner(req);
    const { username, role, password } = req.body || {};

    if (!username || !password) {
        return res.status(400).json({ success: false, error: 'Username and password are required.' });
    }

    const cleanUsername = username.trim();
    const userRole = (String(role || '').toLowerCase() === 'admin') ? 'admin' : 'user';

    if (cleanUsername.toLowerCase() === 'admin') {
        return res.status(400).json({ success: false, error: 'Username is reserved.' });
    }

    try {
        const existingUser = db.prepare('SELECT id FROM system_users WHERE LOWER(username) = LOWER(?)').get([cleanUsername]);
        if (existingUser) {
            return res.status(400).json({ success: false, error: 'Username already exists.' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);
        // Bind this employee directly to the Admin who created them (admin_owner = owner)
        db.prepare('INSERT INTO system_users (username, password, role, admin_owner, created_at) VALUES (?, ?, ?, ?, ?)')
          .run([cleanUsername, hashedPassword, userRole, owner, getPhilippineTime()]);

        logActivity(owner, owner, `Created ${userRole} account: ${cleanUsername}`);
        return res.json({ success: true, message: `${userRole.toUpperCase()} account '${cleanUsername}' created successfully!` });
    } catch (err) {
        console.error('Auth registration error:', err.message);
        return res.status(500).json({ success: false, error: 'Server error during account creation.' });
    }
});

// Update an employee account belonging to this Admin
app.put('/api/admin/users/:id', async (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ success: false, error: 'Unauthorized. Admin access required.' });
    }

    const owner = resolveWorkspaceOwner(req);
    const { password, role } = req.body || {};

    try {
        const target = db.prepare(
            'SELECT id, username, role FROM system_users WHERE id = ? AND LOWER(admin_owner) = LOWER(?)'
        ).get([req.params.id, owner]);

        if (!target) {
            return res.status(404).json({ success: false, error: 'Account not found in your workspace.' });
        }

        const newRole = (target.username.toLowerCase() === owner.toLowerCase())
            ? 'admin'
            : ((String(role || target.role).toLowerCase() === 'admin') ? 'admin' : 'user');

        if (password && password.trim() !== '') {
            if (password.trim().length < 6) {
                return res.status(400).json({ success: false, error: 'Password must be at least 6 characters.' });
            }
            const hashedPassword = await bcrypt.hash(password.trim(), 10);
            db.prepare('UPDATE system_users SET password = ?, role = ? WHERE id = ?')
              .run([hashedPassword, newRole, req.params.id]);
            logActivity(owner, owner, `Updated password and role (${newRole}) for account: ${target.username}`);
        } else {
            db.prepare('UPDATE system_users SET role = ? WHERE id = ?')
              .run([newRole, req.params.id]);
            logActivity(owner, owner, `Updated role (${newRole}) for account: ${target.username}`);
        }

        return res.json({ success: true, message: `Account '${target.username}' updated successfully!` });
    } catch (err) {
        console.error('Update user error:', err.message);
        return res.status(500).json({ success: false, error: 'Server error while updating account.' });
    }
});

// Delete an employee account belonging to this Admin
app.delete('/api/admin/users/:id', (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ success: false, error: 'Unauthorized. Admin access required.' });
    }

    const owner = resolveWorkspaceOwner(req);

    try {
        const target = db.prepare(
            'SELECT username FROM system_users WHERE id = ? AND LOWER(admin_owner) = LOWER(?)'
        ).get([req.params.id, owner]);

        if (!target) {
            return res.status(404).json({ success: false, error: 'Account not found in your workspace.' });
        }
        if (target.username.toLowerCase() === owner.toLowerCase() || target.username.toLowerCase() === 'admin') {
            return res.status(400).json({ success: false, error: 'Cannot delete your own primary Admin account.' });
        }

        db.prepare('DELETE FROM system_users WHERE id = ?').run([req.params.id]);
        logActivity(owner, owner, `Deleted account: ${target.username}`);
        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// Login System User or Admin
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body || {};

    if (!username || !password) {
        return res.status(400).json({ success: false, error: 'Username and password are required.' });
    }

    try {
        const cleanUser = username.trim();
        const user = db.prepare('SELECT * FROM system_users WHERE LOWER(username) = LOWER(?)').get([cleanUser]);
        if (!user) {
            return res.status(401).json({ success: false, error: 'Invalid username or password.' });
        }

        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            return res.status(401).json({ success: false, error: 'Invalid username or password.' });
        }

        const owner = user.role === 'admin' ? user.username : (user.admin_owner || 'admin');
        ensureAdminWorkspace(owner);
        logActivity(owner, user.username, `Logged in (${user.role})`);

        return res.json({
            success: true,
            role: user.role,
            username: user.username,
            adminOwner: owner
        });
    } catch (err) {
        console.error('Login error:', err.message);
        return res.status(500).json({ success: false, error: 'Authentication error.' });
    }
});

// Logout endpoint
app.post('/api/logout', (req, res) => {
    const username = req.body?.username || 'User';
    const owner = resolveWorkspaceOwner(req);
    logActivity(owner, username, 'Logged out of the system');
    return res.json({ success: true });
});

// Admin Activity Logs endpoint (Isolated per Admin)
app.get('/api/admin/logs', (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ error: 'Unauthorized. Admin access required.' });
    }
    const owner = resolveWorkspaceOwner(req);
    try {
        const logs = db.prepare(
            'SELECT * FROM activity_logs WHERE LOWER(admin_owner) = LOWER(?) ORDER BY id DESC LIMIT 200'
        ).all([owner]);
        res.json({ logs });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/* ==========================================
   PHILIPPINE TIME, EVENT INFO, QR & PROFILE
   ========================================== */
app.get('/api/ph-time', (req, res) => {
    const now = new Date();
    const dateStr = now.toLocaleDateString('en-US', {
        timeZone: 'Asia/Manila',
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric'
    });
    const timeStr = now.toLocaleTimeString('en-US', {
        timeZone: 'Asia/Manila',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
    });
    res.json({
        success: true,
        iso: now.toISOString(),
        date: dateStr,
        time: timeStr,
        full: `${dateStr} • ${timeStr} PST`
    });
});

app.get('/api/event-info', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    ensureAdminWorkspace(owner);
    try {
        const cfg = db.prepare('SELECT * FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)').get([owner]);
        res.json({
            success: true,
            event_title: cfg ? cfg.event_title : 'WELCOME TO THE EVENT',
            active_file: cfg ? cfg.active_file : ''
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/update-event-title', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    ensureAdminWorkspace(owner);
    const newTitle = (req.body?.title || '').trim();
    if (!newTitle) {
        return res.status(400).json({ success: false, error: 'Title required.' });
    }

    try {
        const cfg = db.prepare('SELECT * FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)').get([owner]);
        const oldTitle = cfg ? cfg.event_title : 'WELCOME TO THE EVENT';
        db.prepare('UPDATE admin_workspaces SET event_title = ? WHERE LOWER(admin_owner) = LOWER(?)').run([newTitle, owner]);

        logActivity(owner, owner, `Changed event title from '${oldTitle}' to '${newTitle}'`);
        triggerRealtimeUpdates(owner);
        res.json({ success: true, event_title: newTitle });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/event-qrcode', async (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    ensureAdminWorkspace(owner);
    try {
        const cfg = db.prepare('SELECT * FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)').get([owner]);
        const port = process.env.PORT || 3000;
        const regUrl = getLocalNetworkUrl(req, port, owner);
        const qrDataUrl = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&margin=10&data=${encodeURIComponent(regUrl)}`;

        res.json({
            success: true,
            qrCode: qrDataUrl,
            registrationUrl: regUrl,
            event_title: cfg ? cfg.event_title : 'WELCOME TO THE EVENT'
        });
    } catch (err) {
        console.error('QR Code generation error:', err.message);
        res.status(500).json({ success: false, error: 'Failed to generate QR code.' });
    }
});

app.get('/api/user-profile', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    ensureAdminWorkspace(owner);
    try {
        const cfg = db.prepare('SELECT * FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)').get([owner]);
        res.json({
            success: true,
            profile: {
                name: cfg?.user_name || owner,
                role: cfg?.user_role || 'Event Manager',
                profile_pic: cfg?.user_pic || ''
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/user-profile', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    ensureAdminWorkspace(owner);
    const { name, role } = req.body || {};
    try {
        const cfg = db.prepare('SELECT * FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)').get([owner]);
        const updatedName = name ? name.trim() : (cfg?.user_name || owner);
        const updatedRole = role ? role.trim() : (cfg?.user_role || 'Event Manager');

        db.prepare('UPDATE admin_workspaces SET user_name = ?, user_role = ? WHERE LOWER(admin_owner) = LOWER(?)')
          .run([updatedName, updatedRole, owner]);

        logActivity(owner, owner, 'Updated admin profile details');
        res.json({
            success: true,
            profile: {
                name: updatedName,
                role: updatedRole,
                profile_pic: cfg?.user_pic || ''
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/user-profile/upload', uploadProfilePic.single('file'), (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    ensureAdminWorkspace(owner);
    if (!req.file) {
        return res.status(400).json({ success: false, error: 'No file uploaded.' });
    }

    try {
        const picUrl = `/uploads/${req.file.filename}`;
        db.prepare('UPDATE admin_workspaces SET user_pic = ? WHERE LOWER(admin_owner) = LOWER(?)').run([picUrl, owner]);
        const cfg = db.prepare('SELECT * FROM admin_workspaces WHERE LOWER(admin_owner) = LOWER(?)').get([owner]);

        logActivity(owner, owner, 'Uploaded new profile picture');
        res.json({
            success: true,
            profile: {
                name: cfg?.user_name || owner,
                role: cfg?.user_role || 'Event Manager',
                profile_pic: picUrl
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/* ==========================================
   SOCKET.IO REAL-TIME LISTENERS
   ========================================== */
io.on('connection', (socket) => {
    socket.on('checkIn', ({ id }) => {
        const checkInTimeStr = getPhilippineTime();
        try {
            const guest = db.prepare('SELECT admin_owner FROM guests WHERE id = ?').get([id]);
            const res = db.prepare('UPDATE guests SET status = ?, check_in_time = ? WHERE id = ?').run(['Checked-In', checkInTimeStr, id]);
            if (res.changes > 0) {
                io.emit('guestUpdated', { id, status: 'Checked-In', check_in_time: checkInTimeStr });
                triggerRealtimeUpdates(guest?.admin_owner || 'admin');
            }
        } catch (err) {
            console.error('Socket checkIn error:', err.message);
        }
    });

    socket.on('uncheckIn', ({ id }) => {
        try {
            const guest = db.prepare('SELECT admin_owner FROM guests WHERE id = ?').get([id]);
            const res = db.prepare('UPDATE guests SET status = ?, check_in_time = ? WHERE id = ?').run(['Not Checked-In', null, id]);
            if (res.changes > 0) {
                io.emit('guestUpdated', { id, status: 'Not Checked-In', check_in_time: null });
                triggerRealtimeUpdates(guest?.admin_owner || 'admin');
            }
        } catch (err) {
            console.error('Socket uncheckIn error:', err.message);
        }
    });
});

/* ==========================================
   PUBLIC LINK ROUTE
   ========================================== */
app.get('/api/public-link', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    const port = process.env.PORT || 3000;
    const networkUrl = getLocalNetworkUrl(req, port, owner);
    res.json({
        success: true,
        localUrl: `${req.protocol}://localhost:${port}/register.html?owner=${encodeURIComponent(owner)}`,
        networkUrl: networkUrl,
        registrationUrl: networkUrl
    });
});

/* ==========================================
   REST API ENDPOINTS (ISOLATED GUEST MANAGEMENT)
   ========================================== */

app.post('/api/register', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    const { name, nickname, category, seat_plan } = req.body;

    if (!name || name.trim() === '') {
        return res.status(400).json({ success: false, error: 'Pakilagay ang iyong pangalan.' });
    }

    const inputName = name.trim().toLowerCase();
    const cleanWords = inputName.replace(/[^a-z0-9\s]/gi, '').split(/\s+/).filter(Boolean);
    const checkInTimeStr = getPhilippineTime();

    try {
        const allGuests = db.prepare('SELECT * FROM guests WHERE LOWER(admin_owner) = LOWER(?) ORDER BY name ASC').all([owner]);

        const matchedGuest = allGuests.find(g => {
            const dbNameLower = (g.name || '').toLowerCase();
            const dbCleanWords = dbNameLower.replace(/[^a-z0-9\s]/gi, '').split(/\s+/).filter(Boolean);

            if (dbNameLower === inputName) return true;

            const matchingWords = cleanWords.filter(word => dbCleanWords.includes(word));
            if (cleanWords.length >= 2 && matchingWords.length >= 2) return true;

            if (cleanWords.length === 1 && dbCleanWords.includes(cleanWords[0])) return true;

            return false;
        });

        if (matchedGuest) {
            db.prepare('UPDATE guests SET status = ?, check_in_time = ? WHERE id = ?').run(['Checked-In', checkInTimeStr, matchedGuest.id]);

            if (nickname && nickname.trim() !== '') {
                db.prepare('UPDATE guests SET nickname = ? WHERE id = ?').run([nickname.trim(), matchedGuest.id]);
            }

            logActivity(owner, 'Guest Self-Check-in', `Guest checked in: ${matchedGuest.name}`);
            triggerRealtimeUpdates(owner);

            return res.json({
                success: true,
                message: `Thank you for registering, ${matchedGuest.name}!`,
                table_no: matchedGuest.seat_plan || 'Unassigned',
                is_existing: true,
                guest: { ...matchedGuest, status: 'Checked-In', check_in_time: checkInTimeStr }
            });
        }

        const guestCategory = category || 'Walk-in Guest';
        const guestSeat = seat_plan || 'Unassigned';

        const result = db.prepare(`
            INSERT INTO guests (admin_owner, name, nickname, category, seat_plan, status, check_in_time)
            VALUES (?, ?, ?, ?, ?, 'Checked-In', ?)
        `).run([owner, name.trim(), nickname || '', guestCategory, guestSeat, checkInTimeStr]);

        const newId = result.lastInsertRowid;

        logActivity(owner, 'Guest Self-Check-in', `New walk-in registered: ${name.trim()}`);
        triggerRealtimeUpdates(owner);

        return res.json({
            success: true,
            message: `Thank you for registering, ${name.trim()}! Welcome to the event.`,
            table_no: guestSeat,
            is_existing: false,
            id: newId
        });

    } catch (err) {
        console.error('Registration Error:', err.message);
        res.status(500).json({ success: false, error: 'May problema sa pag-save ng registration.' });
    }
});

app.get('/api/dashboard-summary', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    try {
        const row = db.prepare(`
            SELECT 
                COUNT(*) AS total_guests,
                SUM(CASE WHEN status = 'Checked-In' THEN 1 ELSE 0 END) AS checked_in,
                SUM(CASE WHEN status = 'Not Checked-In' OR status IS NULL THEN 1 ELSE 0 END) AS not_checked_in,
                SUM(CASE WHEN category = 'VIP' THEN 1 ELSE 0 END) AS vip_count
            FROM guests
            WHERE LOWER(admin_owner) = LOWER(?)
        `).get([owner]);

        res.json({
            total_guests: row ? row.total_guests || 0 : 0,
            checked_in: row ? row.checked_in || 0 : 0,
            not_checked_in: row ? row.not_checked_in || 0 : 0,
            vip_count: row ? row.vip_count || 0 : 0
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/guests', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    try {
        const rows = db.prepare('SELECT * FROM guests WHERE LOWER(admin_owner) = LOWER(?) ORDER BY name ASC').all([owner]);
        res.json({ guests: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/guests', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    const actor = req.headers['x-username'] || 'Staff';
    const { name, nickname, category, seat_plan } = req.body;
    if (!name) {
        return res.status(400).json({ error: 'Name is required.' });
    }

    const guestCategory = category || 'Guest';
    const guestSeat = seat_plan || 'Unassigned';

    try {
        const result = db.prepare('INSERT INTO guests (admin_owner, name, nickname, category, seat_plan) VALUES (?, ?, ?, ?, ?)')
            .run([owner, name, nickname || '', guestCategory, guestSeat]);
        const newId = result.lastInsertRowid;

        logActivity(owner, actor, `Added guest manually: ${name}`);
        triggerRealtimeUpdates(owner);
        res.json({ success: true, id: newId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/guests/batch-checkin', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    const actor = req.headers['x-username'] || 'Staff';
    const { ids, status } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ error: 'Invalid or empty IDs array.' });
    }

    const isCheckIn = status !== 'Not Checked-In';
    const checkInTimeStr = isCheckIn ? getPhilippineTime() : null;

    const placeholders = ids.map(() => '?').join(',');
    const sql = `UPDATE guests SET status = ?, check_in_time = ? WHERE LOWER(admin_owner) = LOWER(?) AND id IN (${placeholders})`;
    const params = [isCheckIn ? 'Checked-In' : 'Not Checked-In', checkInTimeStr, owner, ...ids];

    try {
        const result = db.prepare(sql).run(params);
        logActivity(owner, actor, `Batch updated ${ids.length} guest(s) to ${isCheckIn ? 'Checked-In' : 'Not Checked-In'}`);
        triggerRealtimeUpdates(owner);
        res.json({ success: true, updatedCount: result.changes });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/guests/all', (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ error: 'Unauthorized. Admin access required.' });
    }

    const owner = resolveWorkspaceOwner(req);
    try {
        clearGuestsForOwner(owner);
        logActivity(owner, owner, 'Cleared all guest records');
        triggerRealtimeUpdates(owner);
        res.json({ success: true, message: 'All guest records cleared.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/table-occupation', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    try {
        const rows = db.prepare(`
            SELECT 
                seat_plan AS table_name,
                COUNT(*) AS total_guests,
                SUM(CASE WHEN status = 'Checked-In' THEN 1 ELSE 0 END) AS checked_in_count
            FROM guests
            WHERE LOWER(admin_owner) = LOWER(?)
            GROUP BY seat_plan
            ORDER BY seat_plan ASC
        `).all([owner]);
        res.json({ tables: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/table-guests/:tableName', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    const tableName = req.params.tableName;
    try {
        const rows = db.prepare(`SELECT * FROM guests WHERE LOWER(admin_owner) = LOWER(?) AND seat_plan = ? ORDER BY name ASC`).all([owner, tableName]);
        res.json({ table_name: tableName, guests: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/recent-files', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    const prefix = `${owner.toLowerCase()}__`;
    try {
        const entries = fs.readdirSync(uploadDir, { withFileTypes: true });
        const validFiles = entries
            .filter(entry => {
                if (!entry.isFile() || entry.name.startsWith('.')) return false;
                const ext = path.extname(entry.name).toLowerCase();
                if (!['.xlsx', '.xls', '.csv'].includes(ext)) return false;
                // Show only files belonging to this Admin workspace
                if (owner.toLowerCase() === 'admin') {
                    return entry.name.toLowerCase().startsWith(prefix) || !entry.name.includes('__');
                }
                return entry.name.toLowerCase().startsWith(prefix);
            })
            .map(entry => {
                const fullPath = path.join(uploadDir, entry.name);
                const stats = fs.statSync(fullPath);
                return { name: entry.name, time: stats.mtimeMs };
            })
            .sort((a, b) => b.time - a.time)
            .map(f => f.name);

        res.json({ files: validFiles });
    } catch (err) {
        console.error('Error reading upload directory:', err);
        res.status(500).json({ error: 'Unable to read uploads directory.' });
    }
});

app.post('/api/load-file', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    const fileName = req.query.name || req.body.fileName;
    if (!fileName) return res.status(400).json({ error: 'Filename is required.' });

    const safeFileName = path.basename(fileName);
    const filePath = path.join(uploadDir, safeFileName);

    if (!isPathInsideDir(filePath, uploadDir) || !fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'File not found on server.' });
    }

    try {
        const importedGuests = parseAndInsertExcel(filePath);
        clearGuestsForOwner(owner);
        bulkInsertGuestsForOwner(owner, importedGuests);
        db.prepare('UPDATE admin_workspaces SET active_file = ? WHERE LOWER(admin_owner) = LOWER(?)').run([safeFileName, owner]);

        logActivity(owner, owner, `Loaded file: ${safeFileName}`);
        triggerRealtimeUpdates(owner);
        res.json({ success: true, count: importedGuests.length, activeFile: safeFileName });
    } catch (error) {
        console.error('Load File Error:', error);
        res.status(500).json({ error: 'Failed to process spreadsheet file.' });
    }
});

app.delete('/api/recent-files/:fileName', (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ error: 'Unauthorized. Admin access required.' });
    }

    const owner = resolveWorkspaceOwner(req);
    const rawFileName = decodeURIComponent(req.params.fileName);
    const safeFileName = path.basename(rawFileName);
    const filePath = path.join(uploadDir, safeFileName);

    if (!isPathInsideDir(filePath, uploadDir)) {
        return res.status(400).json({ error: 'Invalid file path.' });
    }

    if (fs.existsSync(filePath)) {
        safeUnlink(filePath);
    }

    try {
        clearGuestsForOwner(owner);
        db.prepare('UPDATE admin_workspaces SET active_file = ? WHERE LOWER(admin_owner) = LOWER(?)').run(['', owner]);
        logActivity(owner, owner, `Deleted file and cleared records: ${safeFileName}`);
        triggerRealtimeUpdates(owner);

        return res.json({
            success: true,
            message: `File ${safeFileName} and associated guest records cleared.`
        });
    } catch (err) {
        console.error('Error clearing database on file removal:', err.message);
        return res.status(500).json({ error: 'Failed to clear guest database.' });
    }
});

app.put('/api/guests/:id', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    const actor = req.headers['x-username'] || 'Staff';
    const { name, nickname, category, seat_plan } = req.body;
    const guestId = req.params.id;

    try {
        db.prepare(
            `UPDATE guests SET name = ?, nickname = ?, category = ?, seat_plan = ? WHERE id = ? AND LOWER(admin_owner) = LOWER(?)`
        ).run([name, nickname, category, seat_plan, guestId, owner]);

        logActivity(owner, actor, `Updated guest details: ${name}`);
        triggerRealtimeUpdates(owner);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/guests/:id', (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ error: 'Unauthorized. Admin access required.' });
    }

    const owner = resolveWorkspaceOwner(req);
    try {
        db.prepare('DELETE FROM guests WHERE id = ? AND LOWER(admin_owner) = LOWER(?)').run([req.params.id, owner]);
        logActivity(owner, owner, `Deleted guest ID: ${req.params.id}`);
        triggerRealtimeUpdates(owner);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/* ==========================================
   IMPORT & EXPORT ENDPOINTS
   ========================================== */
app.post('/api/import', upload.single('file'), (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ error: 'Unauthorized. Admin access required.' });
    }

    const owner = resolveWorkspaceOwner(req);
    if (!req.file) {
        return res.status(400).json({ error: 'File upload failed. Please send a valid Excel (.xlsx) file.' });
    }

    try {
        const importedGuests = parseAndInsertExcel(req.file.buffer);

        if (importedGuests.length === 0) {
            return res.status(400).json({ error: 'No valid guests found in the file.' });
        }

        clearGuestsForOwner(owner);
        bulkInsertGuestsForOwner(owner, importedGuests);

        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e4);
        const ext = path.extname(req.file.originalname) || '.xlsx';
        const baseName = path.basename(req.file.originalname, ext);
        const savedName = `${owner}__${baseName}-${uniqueSuffix}${ext}`;
        const savePath = path.join(uploadDir, savedName);
        fs.writeFileSync(savePath, req.file.buffer);

        db.prepare('UPDATE admin_workspaces SET active_file = ? WHERE LOWER(admin_owner) = LOWER(?)').run([savedName, owner]);

        logActivity(owner, owner, `Imported ${importedGuests.length} guests from ${req.file.originalname}`);
        triggerRealtimeUpdates(owner);
        res.json({
            success: true,
            count: importedGuests.length,
            activeFile: savedName
        });
    } catch (error) {
        console.error('Import Processing Error:', error);
        res.status(500).json({ error: 'Failed to process Excel file. Please verify file formatting.' });
    }
});

app.get('/api/export', (req, res) => {
    const owner = resolveWorkspaceOwner(req);
    const format = (req.query.format || 'excel').toLowerCase();

    try {
        const rows = db.prepare('SELECT * FROM guests WHERE LOWER(admin_owner) = LOWER(?) ORDER BY name ASC').all([owner]);

        const formattedRows = rows.map(r => ({
            "Name": r.name || '',
            "Nickname": r.nickname || '-',
            "Category": r.category || 'Guest',
            "Table": r.seat_plan || 'Unassigned',
            "Status": r.status || 'Not Checked-In',
            "Check-In Time": r.check_in_time || '-'
        }));

        logActivity(owner, owner, `Exported guest list (${format.toUpperCase()})`);

        if (['docs', 'doc', 'word'].includes(format)) {
            let docHtml = `
                <html xmlns:o='urn:schemas-microsoft-com:office:office' xmlns:w='urn:schemas-microsoft-com:office:word' xmlns='http://www.w3.org/TR/REC-html40'>
                <head>
                    <meta charset="utf-8">
                    <title>Guest List Export</title>
                    <style>
                        body { font-family: Arial, sans-serif; padding: 20px; background-color: #ffffff; color: #333333; }
                        h2 { color: #0066cc; }
                        table { width: 100%; border-collapse: collapse; margin-top: 15px; }
                        th, td { border: 1px solid #dddddd; padding: 8px 12px; text-align: left; }
                        th { background-color: #0066cc; color: #ffffff; }
                        tr:nth-child(even) { background-color: #f9f9f9; }
                    </style>
                </head>
                <body>
                    <h2>Events Management - Guest List</h2>
                    <table>
                        <thead>
                            <tr>
                                <th>Name</th>
                                <th>Nickname</th>
                                <th>Category</th>
                                <th>Table</th>
                                <th>Status</th>
                                <th>Check-In Time</th>
                            </tr>
                        </thead>
                        <tbody>
            `;

            formattedRows.forEach(r => {
                docHtml += `
                    <tr>
                        <td>${escapeHtml(r.Name)}</td>
                        <td>${escapeHtml(r.Nickname)}</td>
                        <td>${escapeHtml(r.Category)}</td>
                        <td>${escapeHtml(r.Table)}</td>
                        <td>${escapeHtml(r.Status)}</td>
                        <td>${escapeHtml(r["Check-In Time"])}</td>
                    </tr>
                `;
            });

            docHtml += `
                        </tbody>
                    </table>
                </body>
                </html>
            `;

            res.setHeader('Content-Type', 'application/msword');
            res.setHeader('Content-Disposition', 'attachment; filename="Guest_List_Export.doc"');
            return res.send(docHtml);
        } else {
            const worksheet = XLSX.utils.json_to_sheet(formattedRows);
            const workbook = XLSX.utils.book_new();
            XLSX.utils.book_append_sheet(workbook, worksheet, 'Attendee List');

            const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });

            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', 'attachment; filename="Guest_List_Export.xlsx"');
            return res.send(buffer);
        }
    } catch (err) {
        console.error('Export Database Error:', err);
        return res.status(500).send('Database export error');
    }
});

/* ==========================================
   SERVER INITIALIZATION & GRACEFUL SHUTDOWN
   ========================================== */
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Public registration page: http://localhost:${PORT}/register.html`);
});

let isShuttingDown = false;

function gracefulShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;

    console.log(`\nReceived ${signal}. Shutting down server gracefully`);

    const forceExitTimeout = setTimeout(() => {
        console.error('Forcefully terminating due to timeout.');
        process.exit(1);
    }, 5000);

    server.close(() => {
        console.log('HTTP/WebSocket server closed.');
        try {
            db.close();
            clearTimeout(forceExitTimeout);
            console.log('Database connection closed. Exiting process.');
            process.exit(0);
        } catch (err) {
            console.error('Error closing SQLite DB:', err.message);
            process.exit(1);
        }
    });
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));