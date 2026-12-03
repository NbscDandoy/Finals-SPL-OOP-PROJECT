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

// Ensure uploads directory exists on server start
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

/* ==========================================
   HELPER FOR PHILIPPINE STANDARD TIME (PST)
   ========================================== */
function getPhilippineTime() {
    const now = new Date();
    const dateStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }); // YYYY-MM-DD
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
    limits: { fileSize: 15 * 1024 * 1024 } // 15MB Limit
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
    limits: { fileSize: 5 * 1024 * 1024 } // 5MB Limit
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

// Serve Login page by default on the root URL (/)
app.get('/', (req, res) => {
    const candidates = ['login.html', 'Login.html'];
    const found = candidates.map(f => path.join(publicPath, f)).find(p => fs.existsSync(p));
    if (found) return res.sendFile(found);
    return res.redirect('/Login.html');
});

app.use(express.static(publicPath));

/* ==========================================
   DATABASE INITIALIZATION & MIGRATIONS
   ========================================== */
const dbPath = path.join(__dirname, 'events.db');
const db = new Database(dbPath);

// Enable Write-Ahead Logging (WAL) for better performance
db.exec('PRAGMA journal_mode = WAL;');

db.exec(`
    CREATE TABLE IF NOT EXISTS guests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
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
        created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        user TEXT NOT NULL,
        action TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS event_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        event_title TEXT DEFAULT 'WELCOME TO THE EVENT',
        active_file TEXT DEFAULT '',
        user_name TEXT DEFAULT 'Admin User',
        user_role TEXT DEFAULT 'Event Manager',
        user_pic TEXT DEFAULT ''
    );
`);

// Seed default event_config row
const existingConfig = db.prepare('SELECT id FROM event_config WHERE id = 1').get();
if (!existingConfig) {
    db.prepare(`
        INSERT INTO event_config (id, event_title, active_file, user_name, user_role, user_pic)
        VALUES (1, 'WELCOME TO THE EVENT', '', 'Admin User', 'Event Manager', '')
    `).run();
}

// Seed default admin account if no users exist yet
const existingAdmin = db.prepare('SELECT id FROM system_users WHERE username = ?').get(['admin']);
if (!existingAdmin) {
    const defaultHash = bcrypt.hashSync('admin123', 10);
    db.prepare('INSERT INTO system_users (username, password, role, created_at) VALUES (?, ?, ?, ?)')
      .run(['admin', defaultHash, 'admin', getPhilippineTime()]);
}

/* ==========================================
   PREPARED STATEMENTS (REUSABLE & OPTIMIZED)
   ========================================== */
const stmtSelectAllGuests = db.prepare('SELECT * FROM guests ORDER BY name ASC');
const stmtInsertGuest = db.prepare('INSERT INTO guests (name, nickname, category, seat_plan) VALUES (?, ?, ?, ?)');
const stmtUpdateStatus = db.prepare('UPDATE guests SET status = ?, check_in_time = ? WHERE id = ?');
const stmtDeleteGuest = db.prepare('DELETE FROM guests WHERE id = ?');
const stmtInsertLog = db.prepare('INSERT INTO activity_logs (timestamp, user, action) VALUES (?, ?, ?)');
const stmtGetConfig = db.prepare('SELECT * FROM event_config WHERE id = 1');

const stmtDashboardMetrics = db.prepare(`
    SELECT 
        COUNT(*) AS total_guests,
        SUM(CASE WHEN status = 'Checked-In' THEN 1 ELSE 0 END) AS checked_in,
        SUM(CASE WHEN status = 'Not Checked-In' OR status IS NULL THEN 1 ELSE 0 END) AS not_checked_in,
        SUM(CASE WHEN category = 'VIP' THEN 1 ELSE 0 END) AS vip_count
    FROM guests
`);

const stmtTableOccupation = db.prepare(`
    SELECT 
        seat_plan AS table_name,
        COUNT(*) AS total_guests,
        SUM(CASE WHEN status = 'Checked-In' THEN 1 ELSE 0 END) AS checked_in_count
    FROM guests
    GROUP BY seat_plan
    ORDER BY seat_plan ASC
`);

/* ==========================================
   HELPER FUNCTIONS & REAL-TIME EMITTERS
   ========================================== */
function logActivity(user, action) {
    try {
        stmtInsertLog.run([getPhilippineTime(), user || 'System', action]);
    } catch (err) {
        console.error('Activity log error:', err.message);
    }
}

function isAdminRequest(req) {
    const headerRole = (req.headers['x-user-role'] || '').toLowerCase();
    return headerRole === 'admin';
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

function getLocalNetworkUrl(req, port) {
    if (process.env.RENDER_EXTERNAL_URL) {
        return `${process.env.RENDER_EXTERNAL_URL}/register.html`;
    }
    const forwardedHost = req.headers['x-forwarded-host'];
    const forwardedProto = req.headers['x-forwarded-proto'] || req.protocol;
    if (forwardedHost) {
        return `${forwardedProto}://${forwardedHost}/register.html`;
    }

    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                return `${req.protocol}://${iface.address}:${port}/register.html`;
            }
        }
    }
    return `${req.protocol}://${req.get('host')}/register.html`;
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

function clearGuestsTable() {
    db.prepare('DELETE FROM guests').run();
    try {
        db.prepare("DELETE FROM sqlite_sequence WHERE name='guests'").run();
    } catch (err) {
        // Safe to ignore if sequence table doesn't exist
    }
}

function bulkInsertGuests(guests) {
    if (!guests || guests.length === 0) return;

    db.exec('BEGIN TRANSACTION');
    try {
        for (const g of guests) {
            stmtInsertGuest.run([g.name, g.nickname, g.category, g.seat_plan]);
        }
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}

function notifyTableOccupationChange() {
    try {
        const rows = stmtTableOccupation.all();
        io.emit('tableOccupationUpdated', { tables: rows });
    } catch (err) {
        console.error('Error in notifyTableOccupationChange:', err.message);
    }
}

function notifyDashboardMetricsChange() {
    try {
        const row = stmtDashboardMetrics.get();
        io.emit('dashboardMetricsUpdated', {
            total_guests: row ? row.total_guests || 0 : 0,
            checked_in: row ? row.checked_in || 0 : 0,
            not_checked_in: row ? row.not_checked_in || 0 : 0,
            vip_count: row ? row.vip_count || 0 : 0
        });
    } catch (err) {
        console.error('Error in notifyDashboardMetricsChange:', err.message);
    }
}

function triggerRealtimeUpdates() {
    io.emit('guestListReload');
    notifyTableOccupationChange();
    notifyDashboardMetricsChange();
}

/* ==========================================
   HTML PAGE ROUTES (LOGIN & REGISTRATION)
   ========================================== */
app.get(['/login', '/login.html', '/Login.html'], (req, res) => {
    const candidates = ['login.html', 'Login.html'];
    const found = candidates.map(f => path.join(publicPath, f)).find(p => fs.existsSync(p));
    if (found) return res.sendFile(found);
    return res.status(404).send(`Login page not found in: ${publicPath}`);
});

app.get(['/registration', '/registration.html'], (req, res) => {
    const filePath = path.join(publicPath, 'registration.html');
    if (fs.existsSync(filePath)) return res.sendFile(filePath);
    return res.status(404).send(`Registration page not found in: ${publicPath}`);
});

app.get(['/register', '/register.html'], (req, res) => {
    const filePath = path.join(publicPath, 'register.html');
    if (fs.existsSync(filePath)) return res.sendFile(filePath);
    return res.status(404).send(`register.html not found in: ${publicPath}`);
});

/* ==========================================
   SYSTEM USER & EMPLOYEE ACCOUNT MANAGEMENT
   ========================================== */

// Public Self-Registration for creating a new ADMIN account (registration.html)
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
        return res.status(400).json({ success: false, error: 'Username "admin" is reserved.' });
    }
    if (password.length < 6) {
        return res.status(400).json({ success: false, error: 'Password must be at least 6 characters.' });
    }

    try {
        const existingUser = db.prepare('SELECT id FROM system_users WHERE LOWER(username) = LOWER(?)').get([cleanUsername]);
        if (existingUser) {
            return res.status(400).json({ success: false, error: 'Username already exists.' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);
        db.prepare('INSERT INTO system_users (username, password, role, created_at) VALUES (?, ?, ?, ?)')
          .run([cleanUsername, hashedPassword, 'admin', getPhilippineTime()]);

        logActivity(cleanUsername, `Registered new Admin account: ${cleanUsername}`);
        return res.json({ success: true, message: `Admin account '${cleanUsername}' created successfully!` });
    } catch (err) {
        console.error('Admin registration error:', err.message);
        return res.status(500).json({ success: false, error: 'Server error during admin registration.' });
    }
});

// List all registered employee/system accounts (Admin Only)
app.get('/api/admin/users', (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ success: false, error: 'Unauthorized. Admin access required.' });
    }
    try {
        const users = db.prepare('SELECT id, username, role, created_at FROM system_users ORDER BY id DESC').all();
        return res.json({ success: true, users });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// Create unlimited Employee / Staff or Admin accounts (Admin Only)
app.post('/api/auth/register', async (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ success: false, error: 'Unauthorized. Only Admins can create accounts.' });
    }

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
        db.prepare('INSERT INTO system_users (username, password, role, created_at) VALUES (?, ?, ?, ?)')
          .run([cleanUsername, hashedPassword, userRole, getPhilippineTime()]);

        logActivity('Admin', `Created ${userRole} account: ${cleanUsername}`);
        return res.json({ success: true, message: `${userRole.toUpperCase()} account '${cleanUsername}' created successfully!` });
    } catch (err) {
        console.error('Auth registration error:', err.message);
        return res.status(500).json({ success: false, error: 'Server error during account creation.' });
    }
});

// Update an employee account password or role (Admin Only)
app.put('/api/admin/users/:id', async (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ success: false, error: 'Unauthorized. Admin access required.' });
    }

    const { password, role } = req.body || {};

    try {
        const target = db.prepare('SELECT id, username, role FROM system_users WHERE id = ?').get([req.params.id]);
        if (!target) {
            return res.status(404).json({ success: false, error: 'User not found.' });
        }

        const newRole = (target.username.toLowerCase() === 'admin')
            ? 'admin'
            : ((String(role || target.role).toLowerCase() === 'admin') ? 'admin' : 'user');

        if (password && password.trim() !== '') {
            if (password.trim().length < 6) {
                return res.status(400).json({ success: false, error: 'Password must be at least 6 characters.' });
            }
            const hashedPassword = await bcrypt.hash(password.trim(), 10);
            db.prepare('UPDATE system_users SET password = ?, role = ? WHERE id = ?')
              .run([hashedPassword, newRole, req.params.id]);
            logActivity('Admin', `Updated password and role (${newRole}) for account: ${target.username}`);
        } else {
            db.prepare('UPDATE system_users SET role = ? WHERE id = ?')
              .run([newRole, req.params.id]);
            logActivity('Admin', `Updated role (${newRole}) for account: ${target.username}`);
        }

        return res.json({ success: true, message: `Account '${target.username}' updated successfully!` });
    } catch (err) {
        console.error('Update user error:', err.message);
        return res.status(500).json({ success: false, error: 'Server error while updating account.' });
    }
});

// Delete an employee account (Admin Only)
app.delete('/api/admin/users/:id', (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ success: false, error: 'Unauthorized. Admin access required.' });
    }

    try {
        const target = db.prepare('SELECT username FROM system_users WHERE id = ?').get([req.params.id]);
        if (!target) {
            return res.status(404).json({ success: false, error: 'User not found.' });
        }
        if (target.username.toLowerCase() === 'admin') {
            return res.status(400).json({ success: false, error: 'Cannot delete the default admin account.' });
        }

        db.prepare('DELETE FROM system_users WHERE id = ?').run([req.params.id]);
        logActivity('Admin', `Deleted account: ${target.username}`);
        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// Login System User or Admin (Case-Insensitive Username)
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

        logActivity(user.username, `Logged in (${user.role})`);
        return res.json({
            success: true,
            role: user.role,
            username: user.username
        });
    } catch (err) {
        console.error('Login error:', err.message);
        return res.status(500).json({ success: false, error: 'Authentication error.' });
    }
});

// Logout endpoint
app.post('/api/logout', (req, res) => {
    const username = req.body?.username || 'User';
    logActivity(username, 'Logged out of the system');
    return res.json({ success: true });
});

// Admin Activity Logs endpoint
app.get('/api/admin/logs', (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ error: 'Unauthorized. Admin access required.' });
    }
    try {
        const logs = db.prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT 200').all();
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
    try {
        const cfg = stmtGetConfig.get();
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
    const newTitle = (req.body?.title || '').trim();
    if (!newTitle) {
        return res.status(400).json({ success: false, error: 'Title required.' });
    }

    try {
        const cfg = stmtGetConfig.get();
        const oldTitle = cfg ? cfg.event_title : 'WELCOME TO THE EVENT';
        db.prepare('UPDATE event_config SET event_title = ? WHERE id = 1').run([newTitle]);

        logActivity('Admin', `Changed event title from '${oldTitle}' to '${newTitle}'`);
        io.emit('guestListReload');
        res.json({ success: true, event_title: newTitle });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/event-qrcode', async (req, res) => {
    try {
        const cfg = stmtGetConfig.get();
        const port = process.env.PORT || 3000;
        const regUrl = getLocalNetworkUrl(req, port);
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
    try {
        const cfg = stmtGetConfig.get();
        res.json({
            success: true,
            profile: {
                name: cfg?.user_name || 'Admin User',
                role: cfg?.user_role || 'Event Manager',
                profile_pic: cfg?.user_pic || ''
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/user-profile', (req, res) => {
    const { name, role } = req.body || {};
    try {
        const cfg = stmtGetConfig.get();
        const updatedName = name ? name.trim() : (cfg?.user_name || 'Admin User');
        const updatedRole = role ? role.trim() : (cfg?.user_role || 'Event Manager');

        db.prepare('UPDATE event_config SET user_name = ?, user_role = ? WHERE id = 1')
          .run([updatedName, updatedRole]);

        logActivity('Admin', 'Updated admin profile details');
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
    if (!req.file) {
        return res.status(400).json({ success: false, error: 'No file uploaded.' });
    }

    try {
        const picUrl = `/uploads/${req.file.filename}`;
        db.prepare('UPDATE event_config SET user_pic = ? WHERE id = 1').run([picUrl]);
        const cfg = stmtGetConfig.get();

        logActivity('Admin', 'Uploaded new profile picture');
        res.json({
            success: true,
            profile: {
                name: cfg?.user_name || 'Admin User',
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
            const res = stmtUpdateStatus.run(['Checked-In', checkInTimeStr, id]);
            if (res.changes > 0) {
                io.emit('guestUpdated', { id, status: 'Checked-In', check_in_time: checkInTimeStr });
                triggerRealtimeUpdates();
            }
        } catch (err) {
            console.error('Socket checkIn error:', err.message);
        }
    });

    socket.on('uncheckIn', ({ id }) => {
        try {
            const res = stmtUpdateStatus.run(['Not Checked-In', null, id]);
            if (res.changes > 0) {
                io.emit('guestUpdated', { id, status: 'Not Checked-In', check_in_time: null });
                triggerRealtimeUpdates();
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
    const port = process.env.PORT || 3000;
    const networkUrl = getLocalNetworkUrl(req, port);
    res.json({
        success: true,
        localUrl: `${req.protocol}://localhost:${port}/register.html`,
        networkUrl: networkUrl,
        registrationUrl: networkUrl
    });
});

/* ==========================================
   REST API ENDPOINTS (GUEST MANAGEMENT)
   ========================================== */

// PUBLIC GUEST SELF-REGISTRATION ENDPOINT (SMART MATCHING & INCLUDES TABLE NO.)
app.post('/api/register', (req, res) => {
    const { name, nickname, category, seat_plan } = req.body;

    if (!name || name.trim() === '') {
        return res.status(400).json({ success: false, error: 'Pakilagay ang iyong pangalan.' });
    }

    const inputName = name.trim().toLowerCase();
    const cleanWords = inputName.replace(/[^a-z0-9\s]/gi, '').split(/\s+/).filter(Boolean);
    const checkInTimeStr = getPhilippineTime();

    try {
        const allGuests = stmtSelectAllGuests.all();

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
            stmtUpdateStatus.run(['Checked-In', checkInTimeStr, matchedGuest.id]);

            if (nickname && nickname.trim() !== '') {
                db.prepare('UPDATE guests SET nickname = ? WHERE id = ?').run([nickname.trim(), matchedGuest.id]);
            }

            logActivity('Guest Self-Check-in', `Guest checked in: ${matchedGuest.name}`);
            triggerRealtimeUpdates();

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
            INSERT INTO guests (name, nickname, category, seat_plan, status, check_in_time)
            VALUES (?, ?, ?, ?, 'Checked-In', ?)
        `).run([name.trim(), nickname || '', guestCategory, guestSeat, checkInTimeStr]);

        const newId = result.lastInsertRowid;

        logActivity('Guest Self-Check-in', `New walk-in registered: ${name.trim()}`);
        triggerRealtimeUpdates();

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
    try {
        const row = stmtDashboardMetrics.get();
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
    try {
        const rows = stmtSelectAllGuests.all();
        res.json({ guests: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/guests', (req, res) => {
    const { name, nickname, category, seat_plan } = req.body;
    if (!name) {
        return res.status(400).json({ error: 'Name is required.' });
    }

    const guestCategory = category || 'Guest';
    const guestSeat = seat_plan || 'Unassigned';

    try {
        const result = stmtInsertGuest.run([name, nickname || '', guestCategory, guestSeat]);
        const newId = result.lastInsertRowid;

        logActivity('Staff', `Added guest manually: ${name}`);
        triggerRealtimeUpdates();
        res.json({ success: true, id: newId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/guests/batch-checkin', (req, res) => {
    const { ids, status } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ error: 'Invalid or empty IDs array.' });
    }

    const isCheckIn = status !== 'Not Checked-In';
    const checkInTimeStr = isCheckIn ? getPhilippineTime() : null;

    const placeholders = ids.map(() => '?').join(',');
    const sql = `UPDATE guests SET status = ?, check_in_time = ? WHERE id IN (${placeholders})`;
    const params = [isCheckIn ? 'Checked-In' : 'Not Checked-In', checkInTimeStr, ...ids];

    try {
        const result = db.prepare(sql).run(params);
        logActivity('Staff', `Batch updated ${ids.length} guest(s) to ${isCheckIn ? 'Checked-In' : 'Not Checked-In'}`);
        triggerRealtimeUpdates();
        res.json({ success: true, updatedCount: result.changes });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/guests/all', (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ error: 'Unauthorized. Admin access required.' });
    }

    try {
        clearGuestsTable();
        logActivity('Admin', 'Cleared all guest records');
        triggerRealtimeUpdates();
        res.json({ success: true, message: 'All guest records cleared.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/table-occupation', (req, res) => {
    try {
        const rows = stmtTableOccupation.all();
        res.json({ tables: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/table-guests/:tableName', (req, res) => {
    const tableName = req.params.tableName;
    try {
        const rows = db.prepare(`SELECT * FROM guests WHERE seat_plan = ? ORDER BY name ASC`).all([tableName]);
        res.json({ table_name: tableName, guests: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/recent-files', (req, res) => {
    try {
        const entries = fs.readdirSync(uploadDir, { withFileTypes: true });
        const validFiles = entries
            .filter(entry => {
                if (!entry.isFile() || entry.name.startsWith('.')) return false;
                const ext = path.extname(entry.name).toLowerCase();
                return ['.xlsx', '.xls', '.csv'].includes(ext);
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
    const fileName = req.query.name || req.body.fileName;
    if (!fileName) return res.status(400).json({ error: 'Filename is required.' });

    const safeFileName = path.basename(fileName);
    const filePath = path.join(uploadDir, safeFileName);

    if (!isPathInsideDir(filePath, uploadDir) || !fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'File not found on server.' });
    }

    try {
        const importedGuests = parseAndInsertExcel(filePath);
        clearGuestsTable();
        bulkInsertGuests(importedGuests);
        db.prepare('UPDATE event_config SET active_file = ? WHERE id = 1').run([safeFileName]);

        logActivity('Admin', `Loaded file: ${safeFileName}`);
        triggerRealtimeUpdates();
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
        clearGuestsTable();
        db.prepare('UPDATE event_config SET active_file = ? WHERE id = 1').run(['']);
        logActivity('Admin', `Deleted file and cleared records: ${safeFileName}`);
        triggerRealtimeUpdates();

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
    const { name, nickname, category, seat_plan } = req.body;
    const guestId = req.params.id;

    try {
        db.prepare(
            `UPDATE guests SET name = ?, nickname = ?, category = ?, seat_plan = ? WHERE id = ?`
        ).run([name, nickname, category, seat_plan, guestId]);

        logActivity('Staff', `Updated guest details: ${name}`);
        triggerRealtimeUpdates();
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/guests/:id', (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ error: 'Unauthorized. Admin access required.' });
    }

    try {
        stmtDeleteGuest.run([req.params.id]);
        logActivity('Admin', `Deleted guest ID: ${req.params.id}`);
        triggerRealtimeUpdates();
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

    if (!req.file) {
        return res.status(400).json({ error: 'File upload failed. Please send a valid Excel (.xlsx) file.' });
    }

    try {
        const importedGuests = parseAndInsertExcel(req.file.buffer);

        if (importedGuests.length === 0) {
            return res.status(400).json({ error: 'No valid guests found in the file.' });
        }

        clearGuestsTable();
        bulkInsertGuests(importedGuests);

        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e4);
        const ext = path.extname(req.file.originalname) || '.xlsx';
        const baseName = path.basename(req.file.originalname, ext);
        const savedName = `${baseName}-${uniqueSuffix}${ext}`;
        const savePath = path.join(uploadDir, savedName);
        fs.writeFileSync(savePath, req.file.buffer);

        db.prepare('UPDATE event_config SET active_file = ? WHERE id = 1').run([savedName]);

        logActivity('Admin', `Imported ${importedGuests.length} guests from ${req.file.originalname}`);
        triggerRealtimeUpdates();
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
    const format = (req.query.format || 'excel').toLowerCase();

    try {
        const rows = stmtSelectAllGuests.all();

        const formattedRows = rows.map(r => ({
            "Name": r.name || '',
            "Nickname": r.nickname || '-',
            "Category": r.category || 'Guest',
            "Table": r.seat_plan || 'Unassigned',
            "Status": r.status || 'Not Checked-In',
            "Check-In Time": r.check_in_time || '-'
        }));

        logActivity('Admin', `Exported guest list (${format.toUpperCase()})`);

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
                    <h2>Events By Anj - Guest List</h2>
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