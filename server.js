require("dotenv").config();

const express = require("express");
const http = require("http");
const https = require("https");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const helmet = require("helmet");
const { Server } = require("socket.io");

const app = express();
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const CHAT_DIR = path.join(DATA_DIR, "chat");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const UPLOAD_DIR = path.join(ROOT, "upload");
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString("hex");
const PORT = Number(process.env.PORT || 3000);
const DISPLAY_NAME_TAKEN_MESSAGE = "Magacan hore ayuu u jiraa. Fadlan dooro magac kale.";

for (const dir of [
  DATA_DIR,
  CHAT_DIR,
  UPLOAD_DIR,
  path.join(UPLOAD_DIR, "profile"),
  path.join(UPLOAD_DIR, "sawir"),
  path.join(UPLOAD_DIR, "video"),
  path.join(UPLOAD_DIR, "audio"),
  path.join(UPLOAD_DIR, "files")
]) fs.mkdirSync(dir, { recursive: true });

async function ensureUsersFile() {
  try {
    await fsp.access(USERS_FILE);
  } catch {
    await fsp.writeFile(USERS_FILE, "[]", "utf8");
  }
}

let writeTail = Promise.resolve();
function serializedWrite(file, value) {
  const operation = writeTail.catch(() => {}).then(async () => {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
    await fsp.rename(tmp, file);
  });
  writeTail = operation.then(() => undefined, () => undefined);
  return operation;
}

function serializedUpdateJson(file, fallback, update) {
  const operation = writeTail.catch(() => {}).then(async () => {
    const value = await readJson(file, fallback);
    const result = await update(value);
    if (result?.write === false) return result.value;
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
    await fsp.rename(tmp, file);
    return result;
  });
  writeTail = operation.then(() => undefined, () => undefined);
  return operation;
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function readUsers() {
  await ensureUsersFile();
  return readJson(USERS_FILE, []);
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    bio: user.bio || "",
    profilePicture: user.profilePicture || "",
    online: onlineUsers.has(user.id)
  };
}

function displayNameKey(value) {
  return String(value).normalize("NFKC").trim().toLowerCase();
}

function authRequired(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return res.status(401).json({ error: "Authentication required" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired session" });
  }
}

function slug(value) {
  return String(value).toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "user";
}

function chatFileName(userA, userB) {
  return `${[userA.id, userB.id].sort().join("-")}.json`;
}

function legacyChatFileName(userA, userB) {
  return `${[slug(userA.username), slug(userB.username)].sort().join("-")}.json`;
}

function mergeMessages(target, source) {
  const knownIds = new Set(target.map(message => message.id));
  for (const message of source) {
    if (!knownIds.has(message.id)) {
      target.push(message);
      knownIds.add(message.id);
    }
  }
  target.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return target;
}

async function migrateLegacyChatNow(userA, userB) {
  const legacyFile = path.join(CHAT_DIR, legacyChatFileName(userA, userB));
  const legacyMessages = await readJson(legacyFile, null);
  if (!Array.isArray(legacyMessages)) return;

  const currentFile = path.join(CHAT_DIR, chatFileName(userA, userB));
  const currentMessages = await readJson(currentFile, []);
  const mergedMessages = mergeMessages(currentMessages, legacyMessages);
  const tmp = `${currentFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(mergedMessages, null, 2), "utf8");
  await fsp.rename(tmp, currentFile);
  try {
    await fsp.unlink(legacyFile);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function getChatFile(userA, userB) {
  const file = path.join(CHAT_DIR, chatFileName(userA, userB));
  const legacyFile = path.join(CHAT_DIR, legacyChatFileName(userA, userB));
  const legacyMessages = await readJson(legacyFile, null);
  if (Array.isArray(legacyMessages)) {
    await serializedUpdateJson(file, [], messages => ({
      messages: mergeMessages(messages, legacyMessages)
    }));
    try {
      await fsp.unlink(legacyFile);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const messages = await readJson(file, []);
  return { file, messages };
}

function escapeBaseName(value) {
  return path.basename(value).replace(/[^a-zA-Z0-9._-]/g, "");
}

const uploadStorage = multer.diskStorage({
  destination(req, file, cb) {
    const type = req.params.type;
    const map = { profile: "profile", sawir: "sawir", video: "video", audio: "audio", files: "files" };
    cb(null, path.join(UPLOAD_DIR, map[type] || "files"));
  },
  filename(req, file, cb) {
    const ext = escapeBaseName(path.extname(file.originalname)).slice(0, 10);
    cb(null, `${Date.now()}-${crypto.randomBytes(12).toString("hex")}${ext}`);
  }
});

const chatMimeTypes = new Set([
  "image/jpeg", "image/png", "image/gif", "image/webp",
  "video/mp4", "video/webm", "audio/mpeg", "audio/wav", "audio/ogg",
  "application/pdf", "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain", "application/zip"
]);

const upload = multer({
  storage: uploadStorage,
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter(req, file, cb) {
    if (req.params.type === "profile" && /^image\/(jpeg|png|gif|webp)$/.test(file.mimetype)) return cb(null, true);
    if (req.params.type !== "profile" && chatMimeTypes.has(file.mimetype)) return cb(null, true);
    cb(new Error("Unsupported file type"));
  }
});

const profileUpload = multer({
  storage: multer.diskStorage({
    destination(_req, _file, cb) {
      cb(null, path.join(UPLOAD_DIR, "profile"));
    },
    filename(_req, file, cb) {
      const ext = escapeBaseName(path.extname(file.originalname)).slice(0, 10);
      cb(null, `${Date.now()}-${crypto.randomBytes(12).toString("hex")}${ext}`);
    }
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter(_req, file, cb) {
    if (/^image\/(jpeg|png|gif|webp)$/.test(file.mimetype)) return cb(null, true);
    cb(new Error("Profile photo must be a JPEG, PNG, GIF or WebP image"));
  }
});

ensureUsersFile();

app.use("/public", express.static(path.join(ROOT, "public"), { dotfiles: "deny" }));
app.use("/uploads", express.static(UPLOAD_DIR, { dotfiles: "deny" }));

app.post("/api/register", async (req, res) => {
  try {
    const { username, password, displayName } = req.body;
    const usernameIsValid = typeof username === "string"
      && username.length >= 3
      && username.length <= 30
      && [...username].every(ch => /[A-Za-z0-9]/.test(ch) || ch === "_" || ch === "-");
    if (!usernameIsValid) {
      return res.status(400).json({ error: "Username must be 3-30 characters using letters, numbers, _ or -" });
    }
    if (!password || password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
    const newDisplayName = (typeof displayName === "string" && displayName.trim() ? displayName.trim() : username);
    if (newDisplayName.length > 60) return res.status(400).json({ error: "Display name must be 60 characters or fewer" });
    const user = {
      id: crypto.randomUUID(),
      username,
      displayName: newDisplayName,
      bio: "",
      profilePicture: "",
      passwordHash: await bcrypt.hash(password, 12),
      createdAt: new Date().toISOString()
    };
    const result = await serializedUpdateJson(USERS_FILE, [], users => {
      if (users.some(u => u.username.toLowerCase() === username.toLowerCase())) {
        return { write: false, value: { error: "Username already exists" } };
      }
      if (users.some(u => displayNameKey(u.displayName) === displayNameKey(newDisplayName))) {
        return { write: false, value: { error: DISPLAY_NAME_TAKEN_MESSAGE } };
      }
      users.push(user);
      return { user };
    });
    if (result.error) return res.status(409).json({ error: result.error });
    const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: "7d" });
    res.status(201).json({ token, user: publicUser(user) });
  } catch (error) {
    res.status(500).json({ error: "Could not create account" });
  }
});

app.post("/api/login", async (req, res) => {
  const { username, password } = req.body;
  const users = await readUsers();
  const user = users.find(u => u.username.toLowerCase() === String(username || "").toLowerCase());
  if (!user || !(await bcrypt.compare(String(password || ""), user.passwordHash))) {
    return res.status(401).json({ error: "Invalid username or password" });
  }
  const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: "7d" });
  res.json({ token, user: publicUser(user) });
});

app.get("/api/me", authRequired, async (req, res) => {
  const user = (await readUsers()).find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json(publicUser(user));
});

app.get("/api/users", authRequired, async (req, res) => {
  const query = String(req.query.q || "").toLowerCase();
  const users = await readUsers();
  res.json(users
    .filter(u => u.id !== req.user.id)
    .filter(u => !query || u.username.toLowerCase().includes(query) || u.displayName.toLowerCase().includes(query))
    .map(publicUser));
});

app.put("/api/profile", authRequired, async (req, res) => {
  const updatedDisplayName = req.body.displayName;
  const updatedUsername = req.body.username;
  if (updatedDisplayName !== undefined
    && (typeof updatedDisplayName !== "string" || !updatedDisplayName.trim() || updatedDisplayName.trim().length > 60)) {
    return res.status(400).json({ error: "Display name must be 1-60 characters" });
  }
  if (updatedUsername !== undefined
    && (typeof updatedUsername !== "string"
      || updatedUsername.trim().length < 3
      || updatedUsername.trim().length > 30
      || ![...updatedUsername.trim()].every(ch => /[A-Za-z0-9]/.test(ch) || ch === "_" || ch === "-"))) {
    return res.status(400).json({ error: "Username must be 3-30 characters using letters, numbers, _ or -" });
  }
  try {
    const result = await serializedUpdateJson(USERS_FILE, [], async users => {
      const user = users.find(u => u.id === req.user.id);
      if (!user) return { write: false, value: null };
      if (updatedUsername !== undefined) {
        const candidate = updatedUsername.trim();
        if (users.some(other => other.id !== user.id && other.username.toLowerCase() === candidate.toLowerCase())) {
          return { write: false, value: { error: "Username-kan hore ayaa loo isticmaalayaa.", status: 409 } };
        }
      }
      if (updatedDisplayName !== undefined) {
        const candidate = updatedDisplayName.trim();
        if (users.some(other => other.id !== user.id && displayNameKey(other.displayName) === displayNameKey(candidate))) {
          return { write: false, value: { error: DISPLAY_NAME_TAKEN_MESSAGE, status: 409 } };
        }
      }
      if (updatedUsername !== undefined && updatedUsername.trim() !== user.username) {
        for (const other of users) {
          if (other.id !== user.id) await migrateLegacyChatNow(user, other);
        }
        user.username = updatedUsername.trim();
      }
      if (updatedDisplayName !== undefined) user.displayName = updatedDisplayName.trim();
      if (req.body.bio !== undefined) user.bio = String(req.body.bio).slice(0, 500);
      return { user: publicUser(user) };
    });
    if (result?.error) return res.status(result.status).json({ error: result.error });
    if (!result) return res.status(404).json({ error: "User not found" });
    const newToken = jwt.sign({ id: req.user.id, username: result.user.username }, JWT_SECRET, { expiresIn: "7d" });
    res.json({ user: result.user, token: newToken });
    io.emit("users:update");
  } catch {
    res.status(500).json({ error: "Could not update profile" });
  }
});

app.post("/api/password", authRequired, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (typeof newPassword !== "string" || newPassword.length < 6) {
      return res.status(400).json({ error: "New password must be at least 6 characters" });
    }

    const result = await serializedUpdateJson(USERS_FILE, [], async users => {
      const user = users.find(u => u.id === req.user.id);
      if (!user) return { write: false, value: { error: "User not found", status: 404 } };
      if (!(await bcrypt.compare(String(currentPassword || ""), user.passwordHash))) {
        return { write: false, value: { error: "Current password is incorrect", status: 401 } };
      }
      user.passwordHash = await bcrypt.hash(newPassword, 12);
      return { success: true };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: "Could not change password" });
  }
});

app.post("/api/upload/profile", authRequired, profileUpload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  try {
    const result = await serializedUpdateJson(USERS_FILE, [], users => {
      const user = users.find(u => u.id === req.user.id);
      if (!user) return { write: false, value: null };
      user.profilePicture = `/uploads/profile/${req.file.filename}`;
      return { user: publicUser(user), path: user.profilePicture };
    });
    if (!result) return res.status(404).json({ error: "User not found" });
    io.emit("users:update");
    res.json(result);
  } catch {
    await fsp.unlink(req.file.path).catch(() => {});
    res.status(500).json({ error: "Could not save profile photo" });
  }
});

app.post("/api/upload/:type", authRequired, upload.single("file"), async (req, res) => {
  if (!["sawir", "video", "audio", "files"].includes(req.params.type)) {
    return res.status(400).json({ error: "Invalid upload category" });
  }
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  res.json({
    path: `/uploads/${req.params.type}/${req.file.filename}`,
    name: req.file.originalname,
    mimeType: req.file.mimetype,
    size: req.file.size
  });
});

app.get("/api/chat/:userId", authRequired, async (req, res) => {
  const users = await readUsers();
  const me = users.find(u => u.id === req.user.id);
  const other = users.find(u => u.id === req.params.userId);
  if (!me || !other) return res.status(404).json({ error: "User not found" });
  const { messages } = await getChatFile(me, other);
  res.json(messages.filter(m => !m.deletedFor?.includes(me.id)));
});

app.delete("/api/messages/:messageId", authRequired, async (req, res) => {
  const scope = req.query.scope;
  if (!["me", "everyone"].includes(scope)) return res.status(400).json({ error: "Invalid delete scope" });
  const users = await readUsers();
  const me = users.find(u => u.id === req.user.id);
  if (!me) return res.status(404).json({ error: "User not found" });

  let changedFile = null;
  let changedMessages = null;
  for (const file of await fsp.readdir(CHAT_DIR)) {
    if (!file.endsWith(".json")) continue;
    const filePath = path.join(CHAT_DIR, file);
    const messages = await readJson(filePath, []);
    const message = messages.find(m => m.id === req.params.messageId);
    if (!message) continue;
    if (scope === "everyone" && message.senderId !== me.id) {
      return res.status(403).json({ error: "Only the sender can delete for everyone" });
    }
    if (scope === "me") {
      message.deletedFor = [...new Set([...(message.deletedFor || []), me.id])];
    } else {
      message.deletedFor = ["everyone"];
    }
    await serializedWrite(filePath, messages);
    changedFile = filePath;
    changedMessages = messages;
    break;
  }
  if (!changedMessages) return res.status(404).json({ error: "Message not found" });
  const remaining = changedMessages.find(m => m.id === req.params.messageId);
  io.emit("message:deleted", { messageId: req.params.messageId, scope, senderId: remaining.senderId, deletedBy: me.id });
  res.json({ success: true });
});

app.get("/api/turn-credentials", authRequired, (req, res) => {
  const ttl = 3600;
  const expires = Math.floor(Date.now() / 1000) + ttl;
  const secret = process.env.TURN_STATIC_SECRET;
  const prefix = process.env.TURN_USERNAME_PREFIX || "connectchat";
  const urls = [process.env.TURN_URL, process.env.TURNS_URL]
    .filter(Boolean)
    .flatMap(value => value.split(",").map(url => url.trim()).filter(Boolean));
  const turnConfigured = Boolean(
    secret
    && !secret.startsWith("change-this")
    && urls.length
    && urls.every(url => !/(localhost|127\.0\.0\.1)/i.test(url))
  );
  if (!turnConfigured) return res.json({ ttl, turnConfigured: false, urls: [], username: "", credential: "" });
  const username = `${expires}:${prefix}:${req.user.id}`;
  const credential = crypto.createHmac("sha1", secret).update(username).digest("base64");
  res.json({ ttl, turnConfigured: true, urls, username, credential, realm: process.env.TURN_REALM || "" });
});

app.get("/", (req, res) => res.sendFile(path.join(ROOT, "public", "index.html")));
app.use(express.static(path.join(ROOT, "public")));

let server;
const keyPath = process.env.HTTPS_KEY_PATH;
const certPath = process.env.HTTPS_CERT_PATH;
if (keyPath && certPath) {
  server = https.createServer({
    key: fs.readFileSync(path.resolve(ROOT, keyPath)),
    cert: fs.readFileSync(path.resolve(ROOT, certPath))
  }, app);
  console.log("HTTPS mode enabled");
} else {
  server = http.createServer(app);
  console.log("Development HTTP mode: set HTTPS_KEY_PATH and HTTPS_CERT_PATH for HTTPS");
}

const io = new Server(server, { cors: { origin: false }, maxHttpBufferSize: 1e6 });
const onlineUsers = new Map();

io.use((socket, next) => {
  try {
    const token = socket.handshake.auth.token;
    socket.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    next(new Error("Authentication required"));
  }
});

io.on("connection", async socket => {
  onlineUsers.set(socket.user.id, socket.id);
  io.emit("presence:update", { userId: socket.user.id, online: true });

  socket.on("disconnect", () => {
    for (const [id, sid] of onlineUsers) if (sid === socket.id) onlineUsers.delete(id);
    io.emit("presence:update", { userId: socket.user.id, online: onlineUsers.has(socket.user.id) });
  });

  socket.on("chat:typing", data => {
    if (!data?.receiverId) return;
    const receiverSocket = onlineUsers.get(data.receiverId);
    if (receiverSocket) io.to(receiverSocket).emit("chat:typing", { senderId: socket.user.id, typing: Boolean(data.typing) });
  });

  socket.on("message:send", async data => {
    try {
      const users = await readUsers();
      const me = users.find(u => u.id === socket.user.id);
      const other = users.find(u => u.id === data.receiverId);
      if (!me || !other) return socket.emit("error:event", { error: "Recipient not found" });

      const type = ["text", "image", "video", "audio", "file"].includes(data.type) ? data.type : "text";
      const text = type === "text" ? String(data.text || "").slice(0, 5000) : "";
      if (!text && !data.file) return;
      const message = {
        id: crypto.randomUUID(),
        senderId: me.id,
        senderName: me.displayName,
        receiverId: other.id,
        type,
        text,
        file: data.file || null,
        timestamp: new Date().toISOString(),
        deletedFor: []
      };
      const { file } = await getChatFile(me, other);
      await serializedUpdateJson(file, [], messages => {
        messages.push(message);
        return { saved: true };
      });
      io.emit("message:new", { receiverId: other.id, senderId: me.id, message });
    } catch {
      socket.emit("error:event", { error: "Could not send message" });
    }
  });

  socket.on("call:offer", data => {
    const target = onlineUsers.get(data.receiverId);
    if (target) io.to(target).emit("call:incoming", {
      senderId: socket.user.id,
      callType: data.callType,
      offer: data.offer,
      callId: data.callId
    });
  });
  socket.on("call:answer", data => {
    const target = onlineUsers.get(data.receiverId);
    if (target) io.to(target).emit("call:answered", { senderId: socket.user.id, answer: data.answer, callId: data.callId });
  });
  socket.on("call:ice", data => {
    const target = onlineUsers.get(data.receiverId);
    if (target) io.to(target).emit("call:ice", { senderId: socket.user.id, candidate: data.candidate, callId: data.callId });
  });
  socket.on("call:reject", data => {
    const target = onlineUsers.get(data.receiverId);
    if (target) io.to(target).emit("call:rejected", { senderId: socket.user.id, callId: data.callId });
  });
  socket.on("call:end", data => {
    const target = onlineUsers.get(data.receiverId);
    if (target) io.to(target).emit("call:ended", { senderId: socket.user.id, callId: data.callId });
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`ConnectChat listening on port ${PORT}`);
});
