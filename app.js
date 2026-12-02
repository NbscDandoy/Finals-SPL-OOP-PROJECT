/* ==========================================
   INITIALIZATION & GLOBAL STATE
   ========================================== */
let guests = [];

// Persistent state for tracking loaded and selected files
let loadedFiles = JSON.parse(localStorage.getItem('loadedFiles')) || [];
let currentActiveFile = localStorage.getItem('currentActiveFile') || '';

// Current User Role ('admin' or 'user')
const currentUserRole = (localStorage.getItem('userRole') || 'user').toLowerCase();
const isAdminUser = currentUserRole === 'admin';

// Global store for occupation totals
let globalOccupationData = [];

// Global store for activity logs
let activityLogsCache = [];

// Cached public registration URL from server
let cachedPublicRegistrationUrl = `${window.location.origin}/register.html`;

// Web Audio API context for audio feedback
let audioCtx = null;

// Socket.IO Instance
let socket = null;

// Helper function to clean timestamp and random numbers from filenames
function formatFileName(filename) {
    if (!filename) return '';
    return filename.replace(/-\d+-\d+(?=\.[^.]+$)/, '');
}

function playSwitchSound(type = 'click') {
    try {
        if (!audioCtx) {
            audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }
        if (audioCtx.state === 'suspended') {
            audioCtx.resume();
        }

        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.connect(gain);
        gain.connect(audioCtx.destination);

        const now = audioCtx.currentTime;

        if (type === 'pull') {
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(120, now);
            osc.frequency.exponentialRampToValueAtTime(40, now + 0.08);
            gain.gain.setValueAtTime(0.3, now);
            gain.gain.exponentialRampToValueAtTime(0.01, now + 0.08);
            osc.start(now);
            osc.stop(now + 0.08);
        } else if (type === 'checkin') {
            osc.type = 'sine';
            osc.frequency.setValueAtTime(523.25, now);
            osc.frequency.setValueAtTime(659.25, now + 0.08);
            gain.gain.setValueAtTime(0.2, now);
            gain.gain.exponentialRampToValueAtTime(0.01, now + 0.25);
            osc.start(now);
            osc.stop(now + 0.25);
        } else {
            osc.type = 'sine';
            osc.frequency.setValueAtTime(300, now);
            osc.frequency.exponentialRampToValueAtTime(80, now + 0.05);
            gain.gain.setValueAtTime(0.25, now);
            gain.gain.exponentialRampToValueAtTime(0.01, now + 0.05);
            osc.start(now);
            osc.stop(now + 0.05);
        }
    } catch (e) {
        console.warn('AudioContext restriction:', e);
    }
}

// DOM Initialization
document.addEventListener('DOMContentLoaded', () => {
    // Public self-registration is disabled; only admins create employee accounts inside the dashboard
    const registerForm = document.getElementById('registerForm');
    if (registerForm) {
        setupRegistrationForm(registerForm);
        return;
    }

    initTheme();
    applyRoleRestrictions();
    setupTabNavigation();
    setupEmployeeAccountManagement();
    loadGuests();
    setupDragAndDrop();
    restoreUIState();
    setupModalKeybinds();
    setupGlobalControls();
    setupEventDelegation();
    setupSelfCheckInLogic();
    setupSocketIO();
    setupSystemUserProfile();
    loadPublicRegistrationLink();

    // Check URL Hash on initial load
    handleRouteHash();

    startLivePolling();
});

/* ==========================================
   REGISTRATION FORM HANDLER (PUBLIC SELF-REGISTRATION DISABLED)
   ========================================== */
function setupRegistrationForm(registerForm) {
    registerForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const msgBox = document.getElementById('msgBox');
        if (msgBox) {
            msgBox.textContent = 'Public employee self-registration is disabled. Please ask an Admin to create your employee account.';
            msgBox.className = 'message-box message-error';
            msgBox.style.display = 'block';
        }
    });
}

/* ==========================================
   ROLE-BASED ACCESS CONTROL (UI RESTRICTIONS)
   ========================================== */
function applyRoleRestrictions() {
    if (isAdminUser) return;

    // Hide elements explicitly marked admin-only
    document.querySelectorAll('.admin-only, [data-role="admin"]').forEach(el => {
        el.classList.add('hidden');
        el.style.display = 'none';
    });

    // Hide file upload drop-zone, admin profile edit controls, logs, and employee management for standard users
    const restrictedIds = [
        'drop-zone',
        'dropZone',
        'btnEditUserProfile',
        'userProfileFileInput',
        'btnNavLogs',
        'btnNavUsers'
    ];

    restrictedIds.forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.classList.add('hidden');
            el.style.display = 'none';
        }
    });
}

// Listener for URL hash changes
window.addEventListener('hashchange', () => {
    handleRouteHash();
});

function handleRouteHash() {
    const hash = window.location.hash;
    if (hash === '#seating') {
        switchTab('tables');
    } else if (hash === '#selfcheckin') {
        switchTab('selfcheckin');
    } else if (hash === '#logs' && isAdminUser) {
        switchTab('logs');
    } else if (hash === '#users' && isAdminUser) {
        switchTab('users');
    } else {
        switchTab('dashboard');
    }
}

/* ==========================================
   PUBLIC REGISTRATION LINK LOADER
   ========================================== */
async function loadPublicRegistrationLink() {
    try {
        const res = await fetch('/api/public-link');
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.success) {
            const isLocalhost = ['localhost', '127.0.0.1'].includes(window.location.hostname);
            cachedPublicRegistrationUrl = isLocalhost
                ? (data.networkUrl || data.registrationUrl || data.localUrl || cachedPublicRegistrationUrl)
                : `${window.location.origin}/register.html`;

            const linkAnchor = document.getElementById('publicRegisterLink') || document.getElementById('publicRegistrationLink');
            if (linkAnchor) {
                linkAnchor.href = cachedPublicRegistrationUrl;
                if (linkAnchor.tagName === 'INPUT') {
                    linkAnchor.value = cachedPublicRegistrationUrl;
                } else {
                    linkAnchor.textContent = cachedPublicRegistrationUrl;
                }
            }
        }
    } catch (err) {
        console.warn('Could not load /api/public-link, using fallback URL:', err);
    }
}

/* ==========================================
   SYSTEM USER PROFILE MANAGEMENT
   ========================================== */
async function setupSystemUserProfile() {
    const fileInput = document.getElementById('userProfileFileInput');
    
    // Header Profile Elements
    const imgEl = document.getElementById('userProfileImg');
    const placeholderEl = document.getElementById('userAvatarPlaceholder');
    const nameDisplay = document.getElementById('userNameDisplay');
    const roleDisplay = document.getElementById('userRoleDisplay');
    
    // Sidebar Profile Elements
    const sidebarImgEl = document.getElementById('sidebarProfileImg');
    const sidebarPlaceholderEl = document.getElementById('sidebarAvatarPlaceholder');
    const sidebarNameDisplay = document.getElementById('sidebarUserNameDisplay');

    const btnEditUserProfile = document.getElementById('btnEditUserProfile');
    const modal = document.getElementById('userProfileModal');
    const form = document.getElementById('userProfileForm');
    const inputName = document.getElementById('inputSystemUserName');
    const inputRole = document.getElementById('inputSystemUserRole');
    const btnCloseModal = document.getElementById('btnCloseUserProfileModal');
    const btnCancelModal = document.getElementById('btnCancelUserProfile');

    function setAvatarImage(srcUrl) {
        const updateAvatar = (imgTag, placeholderTag) => {
            if (!imgTag || !placeholderTag) return;
            if (srcUrl) {
                imgTag.onerror = () => {
                    imgTag.classList.add('hidden');
                    placeholderTag.classList.remove('hidden');
                };
                imgTag.onload = () => {
                    imgTag.classList.remove('hidden');
                    placeholderTag.classList.add('hidden');
                };
                imgTag.src = srcUrl;
            } else {
                imgTag.classList.add('hidden');
                placeholderTag.classList.remove('hidden');
            }
        };

        updateAvatar(imgEl, placeholderEl);
        updateAvatar(sidebarImgEl, sidebarPlaceholderEl);
    }

    let currentName = localStorage.getItem('systemUserName') || (isAdminUser ? 'Admin User' : 'Event Staff');
    let currentRole = localStorage.getItem('systemUserRole') || (isAdminUser ? 'Event Manager' : 'Staff User');
    let currentPic = localStorage.getItem('systemUserProfilePic') || null;

    if (isAdminUser) {
        try {
            const res = await fetch('/api/user-profile');
            if (res.ok) {
                const data = await res.json();
                if (data.success && data.profile) {
                    currentName = data.profile.name || currentName;
                    currentRole = data.profile.role || currentRole;
                    if (data.profile.profile_pic) {
                        currentPic = data.profile.profile_pic;
                    }
                }
            }
        } catch (e) {
            console.warn('Backend user profile fetch failed, using local cache:', e);
        }
    }

    const editPenHtml = isAdminUser ? `<i class="fa-solid fa-pen" style="font-size: 0.65rem; margin-left: 4px; opacity: 0.7;"></i>` : '';

    if (nameDisplay) nameDisplay.textContent = currentName;
    if (sidebarNameDisplay) sidebarNameDisplay.textContent = currentName;
    if (roleDisplay) roleDisplay.innerHTML = `${escapeHtml(currentRole)} ${editPenHtml}`;
    
    const initialChar = currentName.charAt(0).toUpperCase();
    if (placeholderEl) placeholderEl.textContent = initialChar;
    if (sidebarPlaceholderEl) sidebarPlaceholderEl.textContent = initialChar;

    setAvatarImage(currentPic);

    if (!isAdminUser) return;

    if (fileInput) {
        fileInput.addEventListener('change', async (e) => {
            const file = e.target.files[0];
            if (!file) return;

            const formData = new FormData();
            formData.append('file', file);

            try {
                const res = await fetch('/api/user-profile/upload', {
                    method: 'POST',
                    body: formData
                });

                if (res.ok) {
                    const data = await res.json();
                    if (data.success && data.profile && data.profile.profile_pic) {
                        const newPicUrl = data.profile.profile_pic;
                        localStorage.setItem('systemUserProfilePic', newPicUrl);
                        setAvatarImage(newPicUrl);
                        return;
                    }
                }
            } catch (err) {
                console.warn('Failed to upload photo to server, using local preview fallback:', err);
            }

            const reader = new FileReader();
            reader.onload = function (event) {
                const base64Img = event.target.result;
                localStorage.setItem('systemUserProfilePic', base64Img);
                setAvatarImage(base64Img);
            };
            reader.readAsDataURL(file);
        });
    }

    if (btnEditUserProfile && modal) {
        btnEditUserProfile.addEventListener('click', () => {
            if (inputName) inputName.value = currentName;
            if (inputRole) inputRole.value = currentRole;
            modal.classList.remove('hidden');
        });
    }

    const closeUserModal = () => modal && modal.classList.add('hidden');
    if (btnCloseModal) btnCloseModal.addEventListener('click', closeUserModal);
    if (btnCancelModal) btnCancelModal.addEventListener('click', closeUserModal);

    if (form) {
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const newName = inputName.value.trim();
            const newRole = inputRole.value.trim();

            if (!newName || !newRole) return;

            try {
                const res = await fetch('/api/user-profile', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: newName, role: newRole })
                });

                if (res.ok) {
                    const data = await res.json();
                    if (data.success && data.profile) {
                        currentName = data.profile.name;
                        currentRole = data.profile.role;
                        
                        if (nameDisplay) nameDisplay.textContent = currentName;
                        if (sidebarNameDisplay) sidebarNameDisplay.textContent = currentName;
                        if (roleDisplay) roleDisplay.innerHTML = `${escapeHtml(currentRole)} <i class="fa-solid fa-pen" style="font-size: 0.65rem; margin-left: 4px; opacity: 0.7;"></i>`;
                        
                        const newInitial = currentName.charAt(0).toUpperCase();
                        if (placeholderEl) placeholderEl.textContent = newInitial;
                        if (sidebarPlaceholderEl) sidebarPlaceholderEl.textContent = newInitial;

                        localStorage.setItem('systemUserName', currentName);
                        localStorage.setItem('systemUserRole', currentRole);
                        closeUserModal();
                        return;
                    }
                }
            } catch (err) {
                console.warn('Failed to save profile on backend:', err);
            }

            currentName = newName;
            currentRole = newRole;
            localStorage.setItem('systemUserName', newName);
            localStorage.setItem('systemUserRole', newRole);
            
            if (nameDisplay) nameDisplay.textContent = newName;
            if (sidebarNameDisplay) sidebarNameDisplay.textContent = newName;
            if (roleDisplay) roleDisplay.innerHTML = `${escapeHtml(newRole)} <i class="fa-solid fa-pen" style="font-size: 0.65rem; margin-left: 4px; opacity: 0.7;"></i>`;
            
            const newInitial = newName.charAt(0).toUpperCase();
            if (placeholderEl) placeholderEl.textContent = newInitial;
            if (sidebarPlaceholderEl) sidebarPlaceholderEl.textContent = newInitial;

            closeUserModal();
        });
    }
}

/* ==========================================
   REAL-TIME SOCKET.IO INTEGRATION
   ========================================== */
function setupSocketIO() {
    if (typeof io === 'undefined') return;

    socket = io();

    const badge = document.getElementById('socketStatusBadge');
    const badgeText = document.getElementById('socketStatusText');

    socket.on('connect', () => {
        if (badge) badge.className = 'connection-status status-connected';
        if (badgeText) badgeText.textContent = 'Live Updates Active';
    });

    socket.on('disconnect', () => {
        if (badge) badge.className = 'connection-status status-disconnected';
        if (badgeText) badgeText.textContent = 'Reconnecting...';
    });

    socket.on('guestListReload', () => {
        loadGuests();
        const logsView = document.getElementById('mainActivityLogsView');
        if (isAdminUser && logsView && !logsView.classList.contains('hidden')) {
            loadActivityLogs();
        }
    });

    socket.on('guestUpdated', (data) => {
        const guest = guests.find(g => String(g.id) === String(data.id));
        if (guest) {
            guest.status = data.status;
            guest.check_in_time = data.check_in_time;
            applyFilters();
            syncSelectedSelfCheckInGuest();
            if (data.status === 'Checked-In') {
                playSwitchSound('checkin');
            }
        }
    });

    socket.on('tableOccupationUpdated', (data) => {
        if (data && data.tables) {
            globalOccupationData = data.tables;
            renderTableOccupation(globalOccupationData);
        }
    });

    socket.on('dashboardMetricsUpdated', (data) => {
        if (data) {
            const totalEl = document.getElementById('stat-total');
            const checkedEl = document.getElementById('stat-checked');
            const notCheckedEl = document.getElementById('stat-not-checked');

            if (totalEl) totalEl.innerText = data.total_guests || 0;
            if (checkedEl) checkedEl.innerText = data.checked_in || 0;
            if (notCheckedEl) notCheckedEl.innerText = data.not_checked_in || 0;
        }
    });
}

/* ==========================================
   THEME / DARK MODE CONTROLS
   ========================================== */
function initTheme() {
    const themeToggle = document.getElementById('btnThemeToggle');
    const savedTheme = localStorage.getItem('theme');
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const defaultDark = savedTheme ? savedTheme === 'dark' : prefersDark;

    document.documentElement.setAttribute('data-theme', defaultDark ? 'dark' : 'light');
    if (themeToggle) themeToggle.checked = defaultDark;

    if (themeToggle) {
        themeToggle.addEventListener('change', (e) => {
            playSwitchSound('pull');
            const isDark = e.target.checked;
            document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
            localStorage.setItem('theme', isDark ? 'dark' : 'light');
        });
    }
}

/* ==========================================
   VIEW / TAB NAVIGATION CONTROLS
   ========================================== */
function setupTabNavigation() {
    const btnNavDashboard = document.getElementById('btnNavDashboard');
    const btnNavTables = document.getElementById('btnNavTables');
    const btnNavLogs = document.getElementById('btnNavLogs');
    const btnNavUsers = document.getElementById('btnNavUsers');
    const btnRefreshLogs = document.getElementById('btnRefreshLogs');
    const searchLogs = document.getElementById('searchLogs');
    const filterLogUser = document.getElementById('filterLogUser');

    if (btnNavDashboard) btnNavDashboard.addEventListener('click', () => switchTab('dashboard'));
    if (btnNavTables) btnNavTables.addEventListener('click', () => switchTab('tables'));
    if (btnNavLogs) btnNavLogs.addEventListener('click', () => switchTab('logs'));
    if (btnNavUsers) btnNavUsers.addEventListener('click', () => switchTab('users'));
    if (btnRefreshLogs) btnRefreshLogs.addEventListener('click', loadActivityLogs);
    if (searchLogs) searchLogs.addEventListener('input', applyLogFilters);
    if (filterLogUser) filterLogUser.addEventListener('change', applyLogFilters);
}

function switchTab(tab) {
    if ((tab === 'logs' || tab === 'users') && !isAdminUser) {
        tab = 'dashboard';
    }

    const views = {
        dashboard: document.getElementById('mainDashboardView'),
        tables: document.getElementById('mainTablesView'),
        selfcheckin: document.getElementById('mainGuestSelfCheckInView'),
        logs: document.getElementById('mainActivityLogsView'),
        users: document.getElementById('mainUsersView')
    };

    const navBtns = {
        dashboard: document.getElementById('btnNavDashboard'),
        tables: document.getElementById('btnNavTables'),
        logs: document.getElementById('btnNavLogs'),
        users: document.getElementById('btnNavUsers')
    };

    const mainTitle = document.getElementById('mainTitle');

    Object.values(views).forEach(v => v && v.classList.add('hidden'));
    Object.values(navBtns).forEach(b => b && b.classList.remove('active'));

    if (views[tab]) views[tab].classList.remove('hidden');
    if (navBtns[tab]) navBtns[tab].classList.add('active');

    switch (tab) {
        case 'dashboard':
            if (mainTitle) mainTitle.textContent = 'Dashboard';
            break;
        case 'tables':
            if (mainTitle) mainTitle.textContent = 'Seating Capacity Overview';
            loadTableOccupation();
            break;
        case 'selfcheckin':
            if (mainTitle) mainTitle.textContent = 'Guest Self Check-In';
            break;
        case 'logs':
            if (mainTitle) mainTitle.textContent = 'Activity Logs';
            loadActivityLogs();
            break;
        case 'users':
            if (mainTitle) mainTitle.textContent = 'Employee Accounts';
            loadEmployeeAccounts();
            break;
    }

    closeMobileSidebar();
}

/* ==========================================
   EMPLOYEE ACCOUNTS MANAGEMENT (ADMIN ONLY)
   ========================================== */
function setupEmployeeAccountManagement() {
    if (!isAdminUser) return;

    const modal = document.getElementById('createEmployeeModal');
    const btnOpen = document.getElementById('btnOpenCreateEmployeeModal');
    const btnClose = document.getElementById('btnCloseCreateEmployeeModal');
    const btnCancel = document.getElementById('btnCancelCreateEmployee');
    const form = document.getElementById('createEmployeeForm');
    const feedback = document.getElementById('createEmployeeFeedback');

    const closeEmpModal = () => {
        if (modal) modal.classList.add('hidden');
        if (form) form.reset();
        if (feedback) {
            feedback.style.display = 'none';
            feedback.textContent = '';
        }
    };

    if (btnOpen && modal) {
        btnOpen.addEventListener('click', () => {
            if (feedback) feedback.style.display = 'none';
            modal.classList.remove('hidden');
            document.getElementById('empUsername')?.focus();
        });
    }

    if (btnClose) btnClose.addEventListener('click', closeEmpModal);
    if (btnCancel) btnCancel.addEventListener('click', closeEmpModal);

    if (form) {
        form.addEventListener('submit', async (e) => {
            e.preventDefault();

            const username = document.getElementById('empUsername')?.value.trim() || '';
            const role = document.getElementById('empRole')?.value || 'user';
            const password = document.getElementById('empPassword')?.value || '';
            const confirmPassword = document.getElementById('empConfirmPassword')?.value || '';
            const submitBtn = document.getElementById('btnSubmitCreateEmployee');

            if (password !== confirmPassword) {
                if (feedback) {
                    feedback.textContent = 'Passwords do not match.';
                    feedback.style.color = '#ef4444';
                    feedback.style.display = 'block';
                }
                return;
            }

            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.textContent = 'Creating...';
            }

            try {
                const res = await fetch('/api/auth/register', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'x-user-role': currentUserRole
                    },
                    body: JSON.stringify({ username, role, password })
                });

                const data = await res.json();

                if (res.ok && data.success) {
                    closeEmpModal();
                    await loadEmployeeAccounts();
                    alert(`Employee account "${username}" created! They can now log in via login.html.`);
                } else if (feedback) {
                    feedback.textContent = data.error || 'Failed to create employee account.';
                    feedback.style.color = '#ef4444';
                    feedback.style.display = 'block';
                }
            } catch (err) {
                console.error('Create employee error:', err);
                if (feedback) {
                    feedback.textContent = 'Network error while creating account.';
                    feedback.style.color = '#ef4444';
                    feedback.style.display = 'block';
                }
            } finally {
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.textContent = 'Create Account';
                }
            }
        });
    }
}

async function loadEmployeeAccounts() {
    if (!isAdminUser) return;

    const tbody = document.getElementById('employeeAccountsTableBody');
    if (!tbody) return;

    tbody.innerHTML = `<tr><td colspan="4" class="text-center" style="padding: 24px;">Loading employee accounts...</td></tr>`;

    try {
        const res = await fetch('/api/admin/users', {
            headers: { 'x-user-role': currentUserRole }
        });

        if (!res.ok) {
            tbody.innerHTML = `<tr><td colspan="4" class="text-center" style="padding: 24px; color: #ef4444;">Unable to load employee accounts.</td></tr>`;
            return;
        }

        const data = await res.json();
        const users = data.users || [];

        if (users.length === 0) {
            tbody.innerHTML = `<tr><td colspan="4" class="text-center" style="padding: 24px;">No employee accounts found.</td></tr>`;
            return;
        }

        tbody.innerHTML = users.map(u => {
            const isDefaultAdmin = u.username.toLowerCase() === 'admin';
            const roleBadge = u.role === 'admin'
                ? `<span class="badge badge-vip">ADMIN</span>`
                : `<span class="badge badge-guest">EMPLOYEE</span>`;

            const deleteBtn = isDefaultAdmin
                ? `<span style="font-size: 0.8rem; opacity: 0.6;">System Default</span>`
                : `<button type="button" class="btn btn-delete btn-delete-employee" data-user-id="${u.id}" data-username="${escapeHtml(u.username)}" title="Delete Account"><i class="fa-solid fa-trash"></i></button>`;

            return `
                <tr>
                    <td><strong>${escapeHtml(u.username)}</strong></td>
                    <td>${roleBadge}</td>
                    <td style="font-size: 0.85rem; opacity: 0.85;">${escapeHtml(u.created_at || '-')}</td>
                    <td class="text-center">${deleteBtn}</td>
                </tr>
            `;
        }).join('');
    } catch (err) {
        console.error('Error loading employee accounts:', err);
        tbody.innerHTML = `<tr><td colspan="4" class="text-center" style="padding: 24px; color: #ef4444;">Failed to load employee accounts.</td></tr>`;
    }
}

async function deleteEmployeeAccount(id, username) {
    if (!isAdminUser) return;
    if (!confirm(`Remove employee account "${username}"? They will no longer be able to log in.`)) return;

    try {
        const res = await fetch(`/api/admin/users/${id}`, {
            method: 'DELETE',
            headers: { 'x-user-role': currentUserRole }
        });

        if (res.ok) {
            await loadEmployeeAccounts();
        } else {
            const data = await res.json().catch(() => ({}));
            alert(data.error || 'Failed to delete employee account.');
        }
    } catch (err) {
        console.error('Delete employee error:', err);
        alert('Network error while deleting account.');
    }
}

/* ==========================================
   ACTIVITY LOGS DASHBOARD (ADMIN ONLY)
   ========================================== */
async function loadActivityLogs() {
    if (!isAdminUser) return;

    const tbody = document.getElementById('activityLogsTableBody');
    if (tbody) {
        tbody.innerHTML = `<tr><td colspan="3" class="text-center" style="padding: 24px;">Loading activity logs...</td></tr>`;
    }

    try {
        const res = await fetch('/api/admin/logs', {
            headers: { 'x-user-role': currentUserRole }
        });

        if (!res.ok) {
            if (tbody) {
                tbody.innerHTML = `<tr><td colspan="3" class="text-center" style="padding: 24px; color: #ef4444;">Unable to load activity logs.</td></tr>`;
            }
            return;
        }

        const data = await res.json();
        activityLogsCache = data.logs || [];

        updateActivityLogMetrics(activityLogsCache);
        populateLogUserFilter(activityLogsCache);
        applyLogFilters();
    } catch (err) {
        console.error('Error loading activity logs:', err);
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="3" class="text-center" style="padding: 24px; color: #ef4444;">Network error loading activity logs.</td></tr>`;
        }
    }
}

function updateActivityLogMetrics(logs) {
    const totalEl = document.getElementById('log-stat-total');
    const checkInsEl = document.getElementById('log-stat-checkins');
    const usersEl = document.getElementById('log-stat-users');

    const checkInEvents = logs.filter(l => /check|register/i.test(l.action || '')).length;
    const uniqueUsers = new Set(logs.map(l => l.user || l.username).filter(Boolean)).size;

    if (totalEl) totalEl.textContent = logs.length;
    if (checkInsEl) checkInsEl.textContent = checkInEvents;
    if (usersEl) usersEl.textContent = uniqueUsers;
}

function populateLogUserFilter(logs) {
    const select = document.getElementById('filterLogUser');
    if (!select) return;

    const currentVal = select.value;
    const users = [...new Set(logs.map(l => l.user || l.username).filter(Boolean))].sort();

    select.innerHTML = '<option value="">All Users</option>';
    users.forEach(u => {
        const opt = document.createElement('option');
        opt.value = u;
        opt.textContent = u;
        if (u === currentVal) opt.selected = true;
        select.appendChild(opt);
    });
}

function applyLogFilters() {
    const tbody = document.getElementById('activityLogsTableBody');
    if (!tbody) return;

    const query = (document.getElementById('searchLogs')?.value || '').trim().toLowerCase();
    const userFilter = document.getElementById('filterLogUser')?.value || '';

    const filtered = activityLogsCache.filter(log => {
        const actor = log.user || log.username || '';
        const action = log.action || '';
        const timestamp = log.timestamp || '';

        const matchesUser = !userFilter || actor === userFilter;
        const matchesQuery = !query ||
            actor.toLowerCase().includes(query) ||
            action.toLowerCase().includes(query) ||
            timestamp.toLowerCase().includes(query);

        return matchesUser && matchesQuery;
    });

    if (filtered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="3" class="text-center" style="padding: 24px; color: var(--subtext-color);">No matching activity logs found.</td></tr>`;
        return;
    }

    tbody.innerHTML = filtered.map(log => {
        const actor = log.user || log.username || 'System';
        return `
            <tr>
                <td style="white-space: nowrap; font-size: 0.85rem; opacity: 0.85;">${escapeHtml(log.timestamp)}</td>
                <td><span class="badge badge-guest">${escapeHtml(actor)}</span></td>
                <td>${escapeHtml(log.action)}</td>
            </tr>
        `;
    }).join('');
}

/* ==========================================
   GUEST SELF CHECK-IN LOGIC
   ========================================== */
let selectedSelfCheckInGuest = null;

function setupSelfCheckInLogic() {
    const searchInput = document.getElementById('selfCheckInSearch');
    const resultList = document.getElementById('selfCheckInResultList');
    const confirmBtn = document.getElementById('btnSelfConfirmCheckIn');

    if (searchInput && resultList) {
        searchInput.addEventListener('input', (e) => {
            const query = e.target.value.trim().toLowerCase();
            resultList.innerHTML = '';

            if (!query) {
                resultList.classList.add('hidden');
                return;
            }

            const matches = guests.filter(g => 
                (g.name && g.name.toLowerCase().includes(query)) ||
                (g.nickname && g.nickname.toLowerCase().includes(query))
            ).slice(0, 5);

            if (matches.length === 0) {
                resultList.innerHTML = `<li class="no-result">No matching guest found</li>`;
            } else {
                resultList.innerHTML = matches.map(g => `
                    <li class="guest-search-item" data-id="${g.id}">
                        <strong>${escapeHtml(g.name)}</strong>
                        ${g.nickname ? `<small>(${escapeHtml(g.nickname)})</small>` : ''}
                    </li>
                `).join('');
            }
            resultList.classList.remove('hidden');
        });

        resultList.addEventListener('click', (e) => {
            const item = e.target.closest('.guest-search-item');
            if (!item) return;

            const guestId = item.dataset.id;
            selectedSelfCheckInGuest = guests.find(g => String(g.id) === String(guestId));

            if (selectedSelfCheckInGuest) {
                displaySelfCheckInResult(selectedSelfCheckInGuest);
                resultList.classList.add('hidden');
                searchInput.value = selectedSelfCheckInGuest.name;
            }
        });
    }

    if (confirmBtn) {
        confirmBtn.addEventListener('click', async () => {
            if (!selectedSelfCheckInGuest) return;

            confirmBtn.disabled = true;
            const ok = await checkIn(selectedSelfCheckInGuest.id);

            if (ok) {
                playSwitchSound('checkin');
                confirmBtn.innerHTML = `<i class="fa-solid fa-circle-check"></i> Checked-In Successfully!`;
                confirmBtn.style.backgroundColor = 'var(--success-color, #28a745)';
            } else {
                confirmBtn.disabled = false;
            }
        });
    }
}

function displaySelfCheckInResult(guest) {
    const card = document.getElementById('selfCheckInResultCard');
    const nameEl = document.getElementById('selfGuestName');
    const tableBadge = document.getElementById('selfTableBadge');
    const confirmBtn = document.getElementById('btnSelfConfirmCheckIn');

    if (!card) return;

    if (nameEl) nameEl.textContent = guest.name;
    if (tableBadge) tableBadge.textContent = guest.seat_plan ? guest.seat_plan.toUpperCase() : 'UNASSIGNED';

    if (confirmBtn) {
        if (guest.status === 'Checked-In') {
            confirmBtn.disabled = true;
            confirmBtn.innerHTML = `<i class="fa-solid fa-circle-check"></i> Already Checked-In`;
            confirmBtn.style.backgroundColor = 'var(--subtext-color, #6c757d)';
        } else {
            confirmBtn.disabled = false;
            confirmBtn.innerHTML = `<i class="fa-solid fa-circle-check"></i> Check-In Now`;
            confirmBtn.style.backgroundColor = '';
        }
    }

    card.classList.remove('hidden');
}

/* ==========================================
   SIDEBAR, ACTIVE BANNER & FILE STATE
   ========================================== */
function restoreUIState() {
    fetchRecentFiles();
    renderDashboardActiveBanner();
}

function renderUIState() {
    renderRecentFilesSidebar();
    renderDashboardActiveBanner();
}

function setupDragAndDrop() {
    if (!isAdminUser) return;

    const dropZone = document.getElementById('drop-zone') || document.getElementById('dropZone');
    const fileInput = document.getElementById('excelFile') || document.getElementById('fileInput');

    if (!dropZone || !fileInput) return;

    fileInput.setAttribute('multiple', 'multiple');

    dropZone.addEventListener('click', (e) => {
        if (!e.target.closest('.btn-remove-chip') && !e.target.closest('.btn-load-file') && e.target.tagName !== 'LABEL') {
            fileInput.click();
        }
    });

    ['dragenter', 'dragover'].forEach(eventName => {
        dropZone.addEventListener(eventName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropZone.classList.add('drop-zone--over', 'dragover');
        }, false);
    });

    ['dragleave', 'drop'].forEach(eventName => {
        dropZone.addEventListener(eventName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropZone.classList.remove('drop-zone--over', 'dragover');
        }, false);
    });

    dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const files = Array.from(e.dataTransfer.files);
        if (files.length) {
            processSelectedFiles(files);
        }
    });

    fileInput.addEventListener('change', () => {
        const files = Array.from(fileInput.files);
        if (files.length) {
            processSelectedFiles(files);
        }
    });
}

function showLoadingSpinner(show) {
    const spinner = document.getElementById('loadingSpinner') || document.getElementById('spinner');
    if (spinner) {
        if (show) spinner.classList.remove('hidden');
        else spinner.classList.add('hidden');
    }
}

async function processSelectedFiles(files) {
    if (!isAdminUser) {
        alert('Unauthorized. Admin access required.');
        return;
    }

    try {
        showLoadingSpinner(true);
        await uploadExcelFiles(files);
        await Promise.all([
            fetchRecentFiles(),
            loadGuests()
        ]);
    } catch (error) {
        console.error("Error processing files:", error);
    } finally {
        showLoadingSpinner(false);
    }
}

function saveStateToLocalStorage() {
    localStorage.setItem('loadedFiles', JSON.stringify(loadedFiles));
    localStorage.setItem('currentActiveFile', currentActiveFile);
}

async function fetchRecentFiles() {
    try {
        const res = await fetch('/api/recent-files');
        if (!res.ok) return;
        const data = await res.json();
        
        const allowedExtensions = ['.xlsx', '.xls', '.csv'];
        const serverFiles = (data.files || []).filter(fileName => {
            const ext = fileName.slice(((fileName.lastIndexOf(".") - 1) >>> 0) + 2).toLowerCase();
            return allowedExtensions.includes('.' + ext);
        });

        localStorage.setItem('recentUploadedFiles', JSON.stringify(serverFiles.map(name => ({ name }))));
        
        loadedFiles = loadedFiles.filter(f => serverFiles.includes(f));
        if (serverFiles.length > 0 && (!currentActiveFile || !serverFiles.includes(currentActiveFile))) {
            currentActiveFile = serverFiles[0];
        } else if (serverFiles.length === 0) {
            currentActiveFile = '';
            loadedFiles = [];
        }
        
        saveStateToLocalStorage();
        renderUIState();
    } catch (err) {
        console.error('Error fetching recent files:', err);
    }
}

function getRecentFiles() {
    try {
        const data = localStorage.getItem('recentUploadedFiles');
        return data ? JSON.parse(data) : [];
    } catch (e) {
        console.error('Error reading recent files:', e);
        return [];
    }
}

function renderRecentFilesSidebar() {
    const container = document.getElementById('recentFilesContainer') || document.getElementById('recent-files-list');
    if (!container) return;

    const recentFiles = getRecentFiles();

    if (recentFiles.length === 0) {
        container.innerHTML = `<p class="empty-state">No recent files</p>`;
        return;
    }

    container.innerHTML = recentFiles.map(file => {
        const fileName = file.name || file;
        const isCurrent = fileName === currentActiveFile;
        const buttonText = isCurrent ? 'Active' : 'Load';
        const buttonClass = isCurrent ? 'btn-success' : 'btn-primary';
        const disabledAttr = isCurrent ? 'disabled' : '';
        const escapedName = escapeHtml(fileName);

        const deleteBtnHtml = isAdminUser
            ? `<button class="btn-remove-chip btn-delete-file" data-file-name="${escapedName}" title="Remove file">&times;</button>`
            : '';

        return `
            <div class="recent-file-item ${isCurrent ? 'active' : ''}">
                <span class="recent-file-name" title="${escapedName}">
                    <i class="fa-regular fa-file-excel" style="color: var(--success-color, #28a745);"></i> ${escapedName}
                </span>
                <div style="display: flex; align-items: center; gap: 4px; flex-shrink: 0;">
                    <button class="btn-load-file btn ${buttonClass}" style="padding: 2px 8px; font-size: 0.72rem;" ${disabledAttr} data-file-name="${escapedName}">${buttonText}</button>
                    ${deleteBtnHtml}
                </div>
            </div>
        `;
    }).join('');
}

/* ==========================================
   LOAD & REMOVE FILE FUNCTIONS
   ========================================== */
async function selectAndLoadFile(fileName) {
    if (!fileName) return;

    currentActiveFile = fileName;
    
    if (!loadedFiles.includes(fileName)) {
        loadedFiles.push(fileName);
    }

    saveStateToLocalStorage();
    renderUIState();

    try {
        const response = await fetch('/api/load-file', { 
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-user-role': currentUserRole
            },
            body: JSON.stringify({ fileName })
        });

        if (!response.ok) {
            console.error('Failed to switch file on database');
        }
    } catch (err) {
        console.error('Error switching file:', err);
    } finally {
        await Promise.all([
            loadGuests(),
            fetchRecentFiles()
        ]);
    }
}

async function removeRecentFile(e, fileName) {
    if (e) e.stopPropagation();

    if (!isAdminUser) {
        alert('Unauthorized. Admin access required to delete files.');
        return;
    }

    const cleanFileName = formatFileName(fileName);

    if (!confirm(`Are you sure you want to delete "${cleanFileName}"?\n\nThis will clear all guest records associated with this file.`)) {
        return;
    }

    try {
        const res = await fetch(`/api/recent-files/${encodeURIComponent(fileName)}`, { 
            method: 'DELETE',
            headers: { 'x-user-role': currentUserRole }
        });

        if (!res.ok) {
            console.error('Failed to delete file on server');
        }
    } catch (err) {
        console.error('Error syncing file removal:', err);
    } finally {
        loadedFiles = loadedFiles.filter(f => f !== fileName);
        
        if (currentActiveFile === fileName) {
            const remainingFile = loadedFiles.length > 0 ? loadedFiles[loadedFiles.length - 1] : '';
            currentActiveFile = remainingFile;

            if (remainingFile) {
                await selectAndLoadFile(remainingFile);
            } else {
                saveStateToLocalStorage();
                await Promise.all([
                    fetchRecentFiles(),
                    loadGuests()
                ]);
            }
        } else {
            saveStateToLocalStorage();
            await Promise.all([
                fetchRecentFiles(),
                loadGuests()
            ]);
        }
    }
}

function renderDashboardActiveBanner() {
    let totalGuestsCount = guests.length;
    let totalCheckedInCount = guests.filter(g => g.status === 'Checked-In').length;

    const overallPercentage = totalGuestsCount > 0 
        ? Math.round((totalCheckedInCount / totalGuestsCount) * 100) 
        : 0;

    const overallPctEl = document.getElementById('overallAttendancePct');
    const checkedInCountEl = document.getElementById('checkedInCount');
    const totalGuestsCountEl = document.getElementById('totalGuestsCount');

    if (overallPctEl) overallPctEl.textContent = `${overallPercentage}%`;
    if (checkedInCountEl) checkedInCountEl.textContent = totalCheckedInCount;
    if (totalGuestsCountEl) totalGuestsCountEl.textContent = totalGuestsCount;

    const container = document.getElementById('activeFilesContainer') || document.getElementById('dashboardActiveFileBanner');
    if (!container) return;

    if (!currentActiveFile && loadedFiles.length === 0) {
        container.innerHTML = '';
        return;
    }

    const activeTitle = currentActiveFile || loadedFiles[0] || '';

    const chipsHTML = loadedFiles.map(name => {
        const escapedName = escapeHtml(name);
        const removeChipBtn = isAdminUser
            ? `<button type="button" class="btn-remove-chip" data-file-name="${escapedName}" title="Remove File">&times;</button>`
            : '';

        return `
            <span class="file-chip">
                <i class="fa-solid fa-file-excel"></i> ${escapedName}
                ${removeChipBtn}
            </span>
        `;
    }).join(' ');

    container.innerHTML = `
        <div class="active-file-container">
            <div style="font-size: 0.9rem; font-weight: 500;">
                You are selecting: <span style="font-weight: 700; text-decoration: underline;">${escapeHtml(activeTitle)}</span>
            </div>
            <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                <span style="font-size: 0.82rem; opacity: 0.8;">Active File(s):</span>
                ${chipsHTML}
            </div>
        </div>
    `;
}

function clearSelectedChip(event, fileName) {
    if (event) event.stopPropagation();
    removeRecentFile(null, fileName);
}

async function uploadExcelFiles(files) {
    let successCount = 0;

    const uploadPromises = Array.from(files).map(async (file) => {
        const formData = new FormData();
        formData.append('file', file);

        try {
            const res = await fetch('/api/import', {
                method: 'POST',
                headers: { 'x-user-role': currentUserRole },
                body: formData
            });
            if (res.ok) {
                const data = await res.json();
                if (data.activeFile) {
                    currentActiveFile = data.activeFile;
                    if (!loadedFiles.includes(data.activeFile)) {
                        loadedFiles.push(data.activeFile);
                    }
                }
                return true;
            } else {
                const errData = await res.json().catch(() => ({}));
                console.error(`Failed to process ${file.name}:`, errData.error);
                return false;
            }
        } catch (err) {
            console.error(`Error uploading ${file.name}:`, err);
            return false;
        }
    });

    const results = await Promise.all(uploadPromises);
    successCount = results.filter(res => res === true).length;

    const fileInput = document.getElementById('excelFile') || document.getElementById('fileInput');
    if (fileInput) fileInput.value = '';

    if (successCount > 0) {
        saveStateToLocalStorage();
        await loadGuests();
    } else {
        alert('Failed to process uploaded file(s).');
    }
}

/* ==========================================
   GLOBAL CONTROLS & EVENT DELEGATION
   ========================================== */
function copyTextToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
        return navigator.clipboard.writeText(text);
    }
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.style.position = 'fixed';
    textArea.style.left = '-9999px';
    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    try {
        document.execCommand('copy');
        return Promise.resolve();
    } catch (err) {
        return Promise.reject(err);
    } finally {
        document.body.removeChild(textArea);
    }
}

function setupGlobalControls() {
    const btnAddGuest = document.getElementById('btnAddGuest');
    const btnSaveExcel = document.getElementById('btnSaveExcel');
    const btnSaveDocs = document.getElementById('btnSaveDocs');
    const btnLogout = document.getElementById('btnLogout');
    const searchInput = document.getElementById('search');
    const filterCategory = document.getElementById('filterCategory');
    const filterTable = document.getElementById('filterTable');
    const sortBySelect = document.getElementById('sortBy');
    const editForm = document.getElementById('editGuestForm');

    const btnCloseEditModal = document.getElementById('btnCloseEditModal');
    const btnCancelEdit = document.getElementById('btnCancelEdit');
    const btnCloseTableModal = document.getElementById('btnCloseTableModal');
    const btnDismissTableModal = document.getElementById('btnDismissTableModal');

    const btnToggleSidebar = document.getElementById('btnToggleSidebar') || document.getElementById('btnMobileSidebarToggle');
    const sidebarOverlay = document.getElementById('sidebarOverlay');
    const btnCopyPublicLink = document.getElementById('btnCopyPublicLink');

    if (btnAddGuest) btnAddGuest.addEventListener('click', openAddGuestModal);
    if (btnSaveExcel) btnSaveExcel.addEventListener('click', exportExcel);
    if (btnSaveDocs) btnSaveDocs.addEventListener('click', exportDocs);

    if (btnLogout) {
        btnLogout.addEventListener('click', async () => {
            try {
                const res = await fetch('/api/logout', { method: 'POST' });
                const data = await res.json();
                if (data.success) {
                    localStorage.removeItem('userRole');
                    window.location.href = '/login.html';
                }
            } catch (err) {
                console.error('Logout error:', err);
                localStorage.removeItem('userRole');
                window.location.href = '/login.html';
            }
        });
    }

    if (btnCopyPublicLink) {
        btnCopyPublicLink.addEventListener('click', async (e) => {
            e.preventDefault();
            if (!cachedPublicRegistrationUrl) {
                await loadPublicRegistrationLink();
            }
            const publicUrl = cachedPublicRegistrationUrl || `${window.location.origin}/register.html`;
            try {
                await copyTextToClipboard(publicUrl);
                btnCopyPublicLink.innerHTML = `<i class="fa-solid fa-check"></i> Copied!`;
                setTimeout(() => {
                    btnCopyPublicLink.innerHTML = `<i class="fa-solid fa-copy"></i> Copy Link`;
                }, 2000);
            } catch (err) {
                console.error('Failed to copy link:', err);
                prompt('Copy the public registration link below:', publicUrl);
            }
        });
    }

    if (searchInput) {
        let debounceTimer;
        searchInput.addEventListener('input', () => {
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(applyFilters, 200);
        });
    }

    if (filterCategory) filterCategory.addEventListener('change', applyFilters);
    if (filterTable) filterTable.addEventListener('change', applyFilters);
    if (sortBySelect) sortBySelect.addEventListener('change', applyFilters);

    if (editForm) editForm.addEventListener('submit', saveGuestEdit);

    if (btnCloseEditModal) btnCloseEditModal.addEventListener('click', closeEditModal);
    if (btnCancelEdit) btnCancelEdit.addEventListener('click', closeEditModal);
    if (btnCloseTableModal) btnCloseTableModal.addEventListener('click', closeTableModal);
    if (btnDismissTableModal) btnDismissTableModal.addEventListener('click', closeTableModal);

    if (btnToggleSidebar) btnToggleSidebar.addEventListener('click', toggleMobileSidebar);
    if (sidebarOverlay) sidebarOverlay.addEventListener('click', closeMobileSidebar);
}

function toggleMobileSidebar() {
    const sidebar = document.querySelector('.sidebar');
    const overlay = document.getElementById('sidebarOverlay');

    if (sidebar) sidebar.classList.toggle('mobile-active');
    if (overlay) overlay.classList.toggle('active');
}

function closeMobileSidebar() {
    const sidebar = document.querySelector('.sidebar');
    const overlay = document.getElementById('sidebarOverlay');

    if (sidebar) sidebar.classList.remove('mobile-active');
    if (overlay) overlay.classList.remove('active');
}

function setupEventDelegation() {
    const guestTable = document.getElementById('guestTable');
    if (guestTable) {
        guestTable.addEventListener('click', (e) => {
            const target = e.target.closest('button');
            if (!target) return;

            const row = target.closest('tr');
            if (!row) return;

            const guestId = row.dataset.id;
            if (!guestId) return;

            if (target.classList.contains('btn-checkin')) {
                playSwitchSound('checkin');
                checkIn(guestId);
            }
            if (target.classList.contains('btn-undo')) uncheckIn(guestId);
            if (target.classList.contains('btn-edit')) editGuest(guestId);
            if (target.classList.contains('btn-delete')) deleteGuest(guestId);
        });
    }

    // Event delegation for Employee Accounts table delete buttons
    const employeeTableBody = document.getElementById('employeeAccountsTableBody');
    if (employeeTableBody) {
        employeeTableBody.addEventListener('click', (e) => {
            const deleteBtn = e.target.closest('.btn-delete-employee');
            if (!deleteBtn) return;

            const userId = deleteBtn.dataset.userId;
            const username = deleteBtn.dataset.username || 'employee';
            if (userId) {
                deleteEmployeeAccount(userId, username);
            }
        });
    }

    const handleOccupationClick = (containerId, isDashboardView) => {
        const container = document.getElementById(containerId);
        if (container) {
            container.addEventListener('click', (e) => {
                const card = e.target.closest('.table-occupation-card') || e.target.closest('.table-card-item');
                if (card && card.dataset.tableName) {
                    const tableName = card.dataset.tableName;
                    if (isDashboardView) {
                        const filterTable = document.getElementById('filterTable');
                        if (filterTable) {
                            filterTable.value = tableName;
                            applyFilters();
                            filterTable.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        }
                    } else {
                        openTableModal(tableName);
                    }
                }
            });
        }
    };

    handleOccupationClick('mainOccupationGrid', true);
    handleOccupationClick('standaloneOccupationGrid', false);

    const recentFilesContainer = document.getElementById('recentFilesContainer') || document.getElementById('recent-files-list');
    if (recentFilesContainer) {
        recentFilesContainer.addEventListener('click', async (e) => {
            const loadBtn = e.target.closest('.btn-load-file');
            const removeBtn = e.target.closest('.btn-remove-chip') || e.target.closest('.btn-delete-file');

            if (loadBtn && loadBtn.dataset.fileName) {
                await selectAndLoadFile(loadBtn.dataset.fileName);
            } else if (removeBtn && removeBtn.dataset.fileName) {
                await removeRecentFile(e, removeBtn.dataset.fileName);
            }
        });
    }

    const activeFilesContainer = document.getElementById('activeFilesContainer') || document.getElementById('dashboardActiveFileBanner');
    if (activeFilesContainer) {
        activeFilesContainer.addEventListener('click', (e) => {
            const removeBtn = e.target.closest('.btn-remove-chip');
            if (removeBtn && removeBtn.dataset.fileName) {
                clearSelectedChip(e, removeBtn.dataset.fileName);
            }
        });
    }
}

/* ==========================================
   DATA LOADING & OCCUPATION LOGIC
   ========================================== */
async function fetchGuestsList() {
    const response = await fetch('/api/guests');
    if (!response.ok) throw new Error(`HTTP Error: ${response.status}`);
    const data = await response.json();
    return data.guests || data || [];
}

async function loadGuests() {
    try {
        guests = await fetchGuestsList();
        populateTableDropdown();
        applyFilters();
        await loadTableOccupation();
    } catch (error) {
        console.error('Failed to load guest list:', error);
    }
}

async function loadTableOccupation() {
    try {
        const response = await fetch('/api/table-occupation');
        if (!response.ok) throw new Error(`HTTP Error: ${response.status}`);
        const data = await response.json();

        globalOccupationData = data.tables || [];
        renderTableOccupation(globalOccupationData);
        renderDashboardActiveBanner();
    } catch (error) {
        console.error('Failed to load table occupation data:', error);
    }
}

function sortTablesList(tables) {
    return [...tables].sort((a, b) => {
        const nameA = String(a.table_name || a.seat_plan || a || '').trim();
        const nameB = String(b.table_name || b.seat_plan || b || '').trim();

        const getPriority = (name) => {
            if (name.toLowerCase() === 'unassigned') return 3;
            if (name.toUpperCase().startsWith('VIP')) return 1;
            return 2;
        };

        const priorityA = getPriority(nameA);
        const priorityB = getPriority(nameB);

        if (priorityA !== priorityB) {
            return priorityA - priorityB;
        }

        const numA = parseInt(nameA.replace(/\D/g, ''), 10) || 0;
        const numB = parseInt(nameB.replace(/\D/g, ''), 10) || 0;

        return numA - numB;
    });
}

function renderTableOccupation(tables) {
    const standaloneContainer = document.getElementById('standaloneOccupationGrid');
    const mainGridContainer = document.getElementById('mainOccupationGrid');

    if (!tables || tables.length === 0) {
        const emptyHTML = `<p class="empty-state">No table assignments found.</p>`;
        if (standaloneContainer) standaloneContainer.innerHTML = emptyHTML;
        if (mainGridContainer) mainGridContainer.innerHTML = emptyHTML;
        return;
    }

    const sortedTables = sortTablesList(tables);

    const cardsHTML = sortedTables.map(tbl => {
        const tableName = tbl.table_name || 'Unassigned';
        const total = tbl.total_guests || 0;
        const checked = tbl.checked_in_count || 0;
        const percentage = total > 0 ? Math.round((checked / total) * 100) : 0;
        const isFull = total > 0 && checked === total;

        return `
            <div class="table-card-item table-occupation-card ${isFull ? 'table-full' : ''}" 
                 data-table-name="${escapeHtml(tableName)}" 
                 title="Click to view guests">
                <div class="table-occupation-header">
                    <strong>${escapeHtml(tableName)}</strong>
                    <span class="table-count-badge">
                        <strong>${checked}</strong> / ${total}
                    </span>
                </div>
                <div class="table-progress-bar-bg">
                    <div class="table-progress-bar-fill" style="width: ${percentage}%;"></div>
                </div>
            </div>
        `;
    }).join('');

    if (standaloneContainer) standaloneContainer.innerHTML = cardsHTML;
    if (mainGridContainer) mainGridContainer.innerHTML = cardsHTML;
}

/* ==========================================
   SEATING CAPACITY OVERVIEW
   ========================================== */
async function openTableModal(tableName) {
    const modal = document.getElementById('tableGuestsModal');
    const titleEl = document.getElementById('tableModalTitle');
    const listEl = document.getElementById('tableGuestsList');

    if (!modal || !listEl) return;

    if (titleEl) titleEl.textContent = `Seating Overview: ${tableName}`;

    listEl.innerHTML = '<li class="empty-state">Loading guests...</li>';
    modal.classList.remove('hidden');

    try {
        const res = await fetch(`/api/table-guests/${encodeURIComponent(tableName)}`);
        const data = await res.json();
        const tableGuests = data.guests || [];

        if (tableGuests.length === 0) {
            listEl.innerHTML = `<li class="empty-state">No guests assigned to this table.</li>`;
        } else {
            listEl.innerHTML = tableGuests.map(g => {
                const isCheckedIn = g.status === 'Checked-In';
                const guestName = g.name || 'Guest';
                const firstInitial = guestName.charAt(0).toUpperCase();
                
                const avatarHTML = `<div class="guest-avatar-placeholder" style="width: 28px; height: 28px; font-size: 0.75rem;">${escapeHtml(firstInitial)}</div>`;
                
                return `
                    <li class="table-guest-item ${isCheckedIn ? 'checked-in' : ''}">
                        <div style="display: flex; align-items: center; gap: 8px;">
                            ${avatarHTML}
                            <div>
                                <strong>${escapeHtml(g.name)}</strong>
                                ${g.nickname ? `<small style="opacity: 0.7; margin-left: 6px;">(${escapeHtml(g.nickname)})</small>` : ''}
                                <div style="font-size: 0.75rem; color: var(--subtext-color);">Category: ${escapeHtml(g.category || 'Guest')}</div>
                            </div>
                        </div>
                        <span class="status-indicator ${isCheckedIn ? 'status-checked' : 'status-pending'}" style="font-size: 0.85rem;">
                            ${escapeHtml(g.status || 'Not Checked-In')}
                        </span>
                    </li>
                `;
            }).join('');
        }
    } catch (err) {
        console.error('Error fetching table details:', err);
        listEl.innerHTML = '<li class="empty-state">Error loading table details.</li>';
    }
}

function closeTableModal() {
    const modal = document.getElementById('tableGuestsModal');
    if (modal) modal.classList.add('hidden');
}

/* ==========================================
   DYNAMIC DROPDOWNS, FILTERS & SORTING
   ========================================== */
function populateTableDropdown() {
    const tableSelect = document.getElementById('filterTable');
    if (!tableSelect) return;

    const currentSelection = tableSelect.value;
    const uniqueTables = [...new Set(guests.map(g => g.seat_plan))].filter(Boolean);

    const sortedTables = sortTablesList(uniqueTables);

    tableSelect.innerHTML = '<option value="">All Tables</option>';
    sortedTables.forEach(tbl => {
        const option = document.createElement('option');
        option.value = tbl;
        option.textContent = tbl;
        if (tbl === currentSelection) option.selected = true;
        tableSelect.appendChild(option);
    });
}

function applyFilters() {
    const query = (document.getElementById('search')?.value || '').trim().toLowerCase();
    const categoryValue = document.getElementById('filterCategory')?.value || '';
    const tableValue = document.getElementById('filterTable')?.value || '';
    const sortBy = document.getElementById('sortBy')?.value || 'name-asc';

    let filtered = guests.filter(g => {
        const matchesSearch = !query || 
                              (g.name && g.name.toLowerCase().includes(query)) ||
                              (g.nickname && g.nickname.toLowerCase().includes(query));
        const matchesCategory = categoryValue === '' || (g.category && g.category.toUpperCase() === categoryValue.toUpperCase());
        const matchesTable = tableValue === '' || g.seat_plan === tableValue;

        return matchesSearch && matchesCategory && matchesTable;
    });

    filtered.sort((a, b) => {
        const nameA = (a.name || '').trim();
        const nameB = (b.name || '').trim();
        const tableA = (a.seat_plan || 'Unassigned').trim();
        const tableB = (b.seat_plan || 'Unassigned').trim();
        const statusA = (a.status || '').toLowerCase();
        const statusB = (b.status || '').toLowerCase();
        const timeA = a.check_in_time ? new Date(a.check_in_time).getTime() : 0;
        const timeB = b.check_in_time ? new Date(b.check_in_time).getTime() : 0;

        switch (sortBy) {
            case 'name-desc':
                return nameB.localeCompare(nameA);
            case 'table-asc':
                return tableA.localeCompare(tableB, undefined, { numeric: true, sensitivity: 'base' });
            case 'status-checked':
                if (statusA === 'checked-in' && statusB !== 'checked-in') return -1;
                if (statusA !== 'checked-in' && statusB === 'checked-in') return 1;
                return nameA.localeCompare(nameB);
            case 'status-unchecked':
                if (statusA !== 'checked-in' && statusB === 'checked-in') return -1;
                if (statusA === 'checked-in' && statusB !== 'checked-in') return 1;
                return nameA.localeCompare(nameB);
            case 'time-desc':
                return timeB - timeA;
            case 'name-asc':
            default:
                return nameA.localeCompare(nameB);
        }
    });

    renderTable(filtered);
    updateCounters(filtered);
    renderDashboardActiveBanner();
}

function updateCounters(guestsList) {
    const list = guestsList || [];
    const total = list.length;
    const checked = list.filter(g => g.status === 'Checked-In').length;
    const notChecked = total - checked;

    const totalEl = document.getElementById('stat-total');
    const checkedEl = document.getElementById('stat-checked');
    const notCheckedEl = document.getElementById('stat-not-checked');

    if (totalEl) totalEl.innerText = total;
    if (checkedEl) checkedEl.innerText = checked;
    if (notCheckedEl) notCheckedEl.innerText = notChecked;
}

/* ==========================================
   RENDER MAIN DASHBOARD TABLE
   ========================================== */
function renderTable(data) {
    const tbody = document.getElementById('guestTable');
    if (!tbody) return;

    if (data.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="7" class="text-center" style="padding: 24px; color: var(--subtext-color);">
                    No guests found.
                </td>
            </tr>
        `;
        return;
    }

    tbody.innerHTML = data.map(guest => {
        const isCheckedIn = guest.status === 'Checked-In';
        
        let categoryClass = 'badge-guest';
        const catUpper = (guest.category || '').toUpperCase();
        if (catUpper === 'VIP') {
            categoryClass = 'badge-vip';
        } else if (catUpper.includes('WALK')) {
            categoryClass = 'badge-manual';
        }

        const guestName = guest.name || 'Guest';
        const firstInitial = guestName.charAt(0).toUpperCase();

        const avatarHTML = `<div class="guest-avatar-placeholder">${escapeHtml(firstInitial)}</div>`;

        const deleteActionHtml = isAdminUser
            ? `<button class="btn btn-delete" title="Delete guest"><i class="fa-solid fa-trash"></i></button>`
            : '';

        const actionControls = !isCheckedIn ? `
            <button class="btn btn-checkin"><i class="fa-solid fa-check"></i> Check In</button>
            <button class="btn btn-edit" title="Edit guest info"><i class="fa-solid fa-pen-to-square"></i></button>
            ${deleteActionHtml}
        ` : `
            <button class="btn btn-checkin" style="background-color: var(--success-color, #28a745);" disabled><i class="fa-solid fa-check-double"></i> Done</button>
            <button class="btn btn-undo" title="Undo check-in"><i class="fa-solid fa-rotate-left"></i> Undo</button>
            <button class="btn btn-edit" title="Edit guest info"><i class="fa-solid fa-pen-to-square"></i></button>
            ${deleteActionHtml}
        `;

        return `
            <tr id="guest-${guest.id}" data-id="${guest.id}" class="${isCheckedIn ? 'checked-in-row' : ''}">
                <td>
                    <div style="display: flex; align-items: center; gap: 8px;">
                        ${avatarHTML}
                        <strong>${escapeHtml(guest.name)}</strong>
                    </div>
                </td>
                <td>${escapeHtml(guest.nickname || '-')}</td>
                <td><span class="badge ${categoryClass}">${escapeHtml(guest.category || 'Guest')}</span></td>
                <td>${escapeHtml(guest.seat_plan || 'Unassigned')}</td>
                <td><span class="status-indicator ${isCheckedIn ? 'status-checked' : 'status-pending'}">${escapeHtml(guest.status || 'Not Checked-In')}</span></td>
                <td class="time">${escapeHtml(guest.check_in_time || '-')}</td>
                <td>
                    <div class="action-buttons">
                        ${actionControls}
                    </div>
                </td>
            </tr>
        `;
    }).join('');
}

async function updateGuestStatus(id, status) {
    if (socket && socket.connected) {
        if (status === 'Checked-In') {
            socket.emit('checkIn', { id: parseInt(id) });
        } else {
            socket.emit('uncheckIn', { id: parseInt(id) });
        }
        return true;
    }

    try {
        const res = await fetch('/api/guests/batch-checkin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [parseInt(id)], status })
        });
        if (!res.ok) throw new Error(`HTTP Error: ${res.status}`);
        await loadGuests();
        syncSelectedSelfCheckInGuest();
        return true;
    } catch (error) {
        console.error('Failed to update check-in status:', error);
        alert('Could not update check-in status.');
        return false;
    }
}

function checkIn(id) { return updateGuestStatus(id, 'Checked-In'); }
function uncheckIn(id) { return updateGuestStatus(id, 'Not Checked-In'); }

/* ==========================================
   MODAL DIALOGS & EDIT GUEST LOGIC
   ========================================== */
function setupModalKeybinds() {
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            const editModal = document.getElementById('editModal');
            const tableModal = document.getElementById('tableGuestsModal');
            const userModal = document.getElementById('userProfileModal');
            const empModal = document.getElementById('createEmployeeModal');

            if (editModal && !editModal.classList.contains('hidden')) {
                closeEditModal();
            }
            if (tableModal && !tableModal.classList.contains('hidden')) {
                closeTableModal();
            }
            if (userModal && !userModal.classList.contains('hidden')) {
                userModal.classList.add('hidden');
            }
            if (empModal && !empModal.classList.contains('hidden')) {
                empModal.classList.add('hidden');
            }
        }
    });
}

function openAddGuestModal() {
    document.getElementById('editGuestId').value = '';
    document.getElementById('editName').value = '';
    document.getElementById('editNickname').value = '';
    document.getElementById('editCategory').value = 'Guest';
    document.getElementById('editTable').value = '';

    const titleEl = document.getElementById('editModalTitle');
    if (titleEl) titleEl.textContent = 'Add Guest';

    const modal = document.getElementById('editModal');
    if (modal) {
        modal.classList.remove('hidden');
        document.getElementById('editName').focus();
    }
}

function editGuest(id) {
    const guest = guests.find(g => String(g.id) === String(id));
    if (!guest) return;

    document.getElementById('editGuestId').value = guest.id;
    document.getElementById('editName').value = guest.name || '';
    document.getElementById('editNickname').value = guest.nickname || '';
    
    const categorySelect = document.getElementById('editCategory');
    if (categorySelect) {
        const catUpper = (guest.category || '').toUpperCase();
        if (catUpper === 'VIP') categorySelect.value = 'VIP';
        else if (catUpper.includes('WALK')) categorySelect.value = 'Walk-in Guest';
        else categorySelect.value = 'Guest';
    }

    document.getElementById('editTable').value = guest.seat_plan || '';

    const titleEl = document.getElementById('editModalTitle');
    if (titleEl) titleEl.textContent = 'Edit Guest Details';

    const modal = document.getElementById('editModal');
    if (modal) {
        modal.classList.remove('hidden');
        document.getElementById('editName').focus();
    }
}

function closeEditModal() {
    const modal = document.getElementById('editModal');
    if (modal) modal.classList.add('hidden');
}

async function saveGuestEdit(e) {
    e.preventDefault();

    const id = document.getElementById('editGuestId').value;
    const newName = document.getElementById('editName').value.trim();
    const newNickname = document.getElementById('editNickname').value.trim();
    const newCategory = document.getElementById('editCategory').value;
    const newTable = document.getElementById('editTable').value.trim();

    if (!newName) {
        alert('Please enter a guest name.');
        return;
    }

    const isEdit = Boolean(id);
    const url = isEdit ? `/api/guests/${id}` : '/api/guests';
    const method = isEdit ? 'PUT' : 'POST';

    try {
        const res = await fetch(url, {
            method: method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: newName,
                nickname: newNickname,
                category: newCategory,
                seat_plan: newTable || 'Unassigned'
            })
        });

        if (res.ok) {
            closeEditModal();
            loadGuests();
        } else {
            const errData = await res.json().catch(() => ({}));
            alert(errData.error || 'Failed to save guest info.');
        }
    } catch (err) {
        console.error('Save error:', err);
        alert('Network error while saving changes.');
    }
}

async function deleteGuest(id) {
    if (!isAdminUser) {
        alert('Unauthorized. Admin access required to delete guests.');
        return;
    }

    if (confirm('Are you sure you want to delete this guest?')) {
        try {
            const res = await fetch(`/api/guests/${id}`, {
                method: 'DELETE',
                headers: { 'x-user-role': currentUserRole }
            });
            if (res.ok) {
                loadGuests();
            } else {
                alert('Failed to delete guest.');
            }
        } catch (err) {
            console.error('Delete error:', err);
            alert('Failed to delete guest.');
        }
    }
}

/* ==========================================
   EXPORTS & HELPERS
   ========================================== */
function exportExcel() {
    window.location.href = '/api/export?format=excel';
}

function exportDocs() {
    window.location.href = '/api/export?format=docs';
}

function escapeHtml(text) {
    if (text === null || text === undefined) return '';
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/* ==========================================
   LIVE UPDATES (FALLBACK POLLING)
   ========================================== */
const POLL_INTERVAL_MS = 5000;
let pollTimer = null;
let pollInFlight = false;

function isModalOpen() {
    return !!document.querySelector('.modal-overlay:not(.hidden)');
}

function syncSelectedSelfCheckInGuest() {
    if (!selectedSelfCheckInGuest) return;

    const fresh = guests.find(g => String(g.id) === String(selectedSelfCheckInGuest.id));
    if (fresh) {
        selectedSelfCheckInGuest = fresh;
        displaySelfCheckInResult(selectedSelfCheckInGuest);
    }
}

async function refreshLiveData() {
    if (socket && socket.connected) return;
    if (pollInFlight || document.hidden || isModalOpen()) return;

    pollInFlight = true;
    try {
        await loadGuests();
        syncSelectedSelfCheckInGuest();
    } finally {
        pollInFlight = false;
    }
}

function startLivePolling() {
    if (pollTimer) return;

    pollTimer = setInterval(refreshLiveData, POLL_INTERVAL_MS);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) refreshLiveData();
    });
}