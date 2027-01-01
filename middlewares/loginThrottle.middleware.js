/**
 * Slows down password guessing on the login routes. Only failed logins (401) are
 * counted, so normal use is never blocked. Counts live in memory: a restart clears them.
 */
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_ACCOUNT_AND_IP = 10;
const MAX_PER_ACCOUNT = 100;
const MAX_PER_IP = 200;
const MAX_TRACKED = 20000;

const failures = new Map();

const readCount = (key, now) => {
    const entry = failures.get(key);
    if (!entry) return 0;
    if (entry.expiresAt <= now) {
        failures.delete(key);
        return 0;
    }
    return entry.count;
};

const addFailure = (key, now) => {
    const count = readCount(key, now);
    if (!count && failures.size >= MAX_TRACKED) {
        for (const [oldKey, entry] of failures) {
            if (entry.expiresAt <= now) failures.delete(oldKey);
        }
        if (failures.size >= MAX_TRACKED) failures.delete(failures.keys().next().value);
    }
    failures.set(key, { count: count + 1, expiresAt: count ? failures.get(key).expiresAt : now + WINDOW_MS });
};

// nginx sets X-Real-IP to the caller's address (see nginx-performance.conf).
const clientIp = (req) => String(req.get("x-real-ip") || req.ip || req.socket?.remoteAddress || "");

export const loginThrottle = (scope) => (req, res, next) => {
    const { username, email, password } = req.body || {};
    for (const value of [username, email, password]) {
        if (value !== undefined && value !== null && typeof value !== "string") {
            return res.status(400).json({ success: false, message: "Invalid login details" });
        }
    }

    const account = String(username || email || "").trim().toLowerCase();
    const ip = clientIp(req);
    const pairKey = `${scope}|pair|${account}|${ip}`;
    const accountKey = `${scope}|account|${account}`;
    const ipKey = `${scope}|ip|${ip}`;
    const now = Date.now();

    if (
        readCount(pairKey, now) >= MAX_PER_ACCOUNT_AND_IP ||
        readCount(accountKey, now) >= MAX_PER_ACCOUNT ||
        readCount(ipKey, now) >= MAX_PER_IP
    ) {
        res.set("Retry-After", String(WINDOW_MS / 1000));
        return res.status(429).json({
            success: false,
            message: "बहुत बार गलत पासवर्ड डाला गया है। 15 मिनट बाद फिर कोशिश करें।",
        });
    }

    res.on("finish", () => {
        if (res.statusCode === 401) {
            [pairKey, accountKey, ipKey].forEach((key) => addFailure(key, Date.now()));
        } else if (res.statusCode < 300) {
            failures.delete(pairKey);
        }
    });
    return next();
};
