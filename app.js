const $ = (selector) => document.querySelector(selector);
const authView = $("#authView");
const appView = $("#appView");
let token = localStorage.getItem("connectchat_token");
let me = null;
let users = [];
let activeUser = null;
let socket = null;
let isRegister = false;
let peerConnection = null;
let localStream = null;
let incomingCall = null;
let activeCall = null;
let typingTimer = null;
let pendingIceCandidates = [];

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (!(options.body instanceof FormData)) headers["Content-Type"] = headers["Content-Type"] || "application/json";
  const response = await fetch(path, { ...options, headers });
  let data = {};
  try { data = await response.json(); } catch {}
  if (!response.ok) throw new Error(data.error || "Request failed");
  return data;
}

function setImage(element, user) {
  element.style.backgroundImage = user?.profilePicture ? `url("${user.profilePicture}")` : "";
  element.textContent = user?.profilePicture ? "" : (user?.displayName || user?.username || "?").charAt(0).toUpperCase();
}

function escapeHtml(value) {
  const div = document.createElement("div");
  div.textContent = String(value);
  return div.innerHTML;
}

$("#authSwitch").addEventListener("click", () => {
  isRegister = !isRegister;
  $("#authTitle").textContent = isRegister ? "Create an account" : "Welcome back";
  $("#authSubtitle").textContent = isRegister ? "Join the conversation with a new profile." : "Sign in to continue your conversations.";
  $("#authSubmit").textContent = isRegister ? "Create account" : "Sign in";
  $("#authSwitchText").textContent = isRegister ? "Already have an account?" : "New to ConnectChat?";
  $("#authSwitch").textContent = isRegister ? "Sign in" : "Create account";
  $("#displayNameField").hidden = !isRegister;
  $("#authPassword").autocomplete = isRegister ? "new-password" : "current-password";
});

$("#authForm").onsubmit = async event => {
  event.preventDefault();
  $("#authError").textContent = "";
  const username = $("#authUsername").value.trim();
  const password = $("#authPassword").value;
  try {
    const data = isRegister
      ? await api("/api/register", { method: "POST", body: JSON.stringify({ username, password, displayName: $("#authDisplayName").value.trim() || username }) })
      : await api("/api/login", { method: "POST", body: JSON.stringify({ username, password }) });
    token = data.token;
    localStorage.setItem("connectchat_token", token);
    await startApp(data.user);
  } catch (error) {
    $("#authError").textContent = error.message;
  }
};

async function startApp(currentUser) {
  me = currentUser;
  authView.hidden = true;
  appView.hidden = false;
  setImage($("#profileButton"), me);
  socket = io({ auth: { token } });
  socket.on("presence:update", () => refreshUsers());
  socket.on("users:update", () => refreshUsers());
  socket.on("message:new", event => {
    if (activeUser && (event.senderId === activeUser.id || event.receiverId === activeUser.id)) {
      if (event.message.deletedFor?.includes(me.id) || event.message.deletedFor?.includes("everyone")) return;
      renderMessage(event.message);
      scrollMessages();
    }
  });
  socket.on("message:deleted", event => {
    const node = document.querySelector(`[data-message-id="${event.messageId}"]`);
    if (node) {
      if (event.scope === "everyone") {
        node.querySelector(".message").innerHTML = '<span class="message-time">This message was deleted</span>';
      } else if (event.deletedBy === me.id) {
        node.remove();
      }
    }
  });
  socket.on("chat:typing", event => {
    if (activeUser?.id === event.senderId) {
      $("#typingIndicator").textContent = event.typing ? "typing..." : "";
    }
  });
  socket.on("call:incoming", handleIncomingCall);
  socket.on("call:answered", handleCallAnswered);
  socket.on("call:ice", handleRemoteIce);
  socket.on("call:rejected", () => endCallUI("Call rejected", false));
  socket.on("call:ended", () => endCallUI("Call ended", false));
  socket.on("error:event", event => alert(event.error));
  await refreshUsers();
  if (activeUser) openChat(activeUser);
}

async function refreshUsers() {
  const query = $("#userSearch").value;
  users = await api(`/api/users?q=${encodeURIComponent(query)}`);
  renderUserList();
}

function avatarMarkup(user) {
  const image = user.profilePicture ? `style="background-image:url('${user.profilePicture}')"` : "";
  const initial = (user.displayName || user.username || "?").charAt(0).toUpperCase();
  return `<div class="avatar" ${image}>${user.profilePicture ? "" : initial}</div>`;
}

function renderUserList() {
  $("#userCount").textContent = users.length;
  $("#userList").innerHTML = users.map(user => `
    <button class="user-item ${activeUser?.id === user.id ? "active" : ""}" data-user-id="${user.id}">
      <div class="avatar-wrap">${avatarMarkup(user)}<span class="presence ${user.online ? "online" : ""}"></span></div>
      <div class="user-meta"><strong>${escapeHtml(user.displayName)}</strong><span>@${escapeHtml(user.username)}</span></div>
    </button>
  `).join("");
  document.querySelectorAll(".user-item").forEach(button => {
    button.addEventListener("click", () => {
      const user = users.find(u => u.id === button.dataset.userId);
      openChat(user);
    });
  });
}

$("#userSearch").addEventListener("input", () => refreshUsers());

async function openChat(user) {
  activeUser = user;
  appView.classList.add("chat-open");
  $("#chatName").textContent = user.displayName;
  $("#chatStatus").textContent = user.online ? "Online" : "Offline";
  setImage($("#chatAvatar"), user);
  $("#callActions").hidden = false;
  $("#composer").hidden = false;
  $("#messages").innerHTML = "";
  renderUserList();
  try {
    const messages = await api(`/api/chat/${user.id}`);
    messages.forEach(renderMessage);
    scrollMessages();
  } catch (error) {
    alert(error.message);
  }
}

$("#mobileBack").addEventListener("click", () => appView.classList.remove("chat-open"));

function scrollMessages() {
  const area = $("#messages");
  area.scrollTop = area.scrollHeight;
}

function renderMessage(message) {
  if (message.deletedFor?.includes("everyone")) {
    message = { ...message, type: "deleted", text: "This message was deleted" };
  }
  const mine = message.senderId === me.id;
  let content = "";
  if (message.type === "deleted") {
    content = `<span class="message-time">${escapeHtml(message.text)}</span>`;
  } else if (message.type === "text") {
    content = `<span class="message-text">${escapeHtml(message.text)}</span>`;
  } else if (message.type === "image") {
    content = `<a href="${escapeHtml(message.file.path)}" target="_blank" rel="noopener"><img class="message-file" src="${escapeHtml(message.file.path)}" alt="${escapeHtml(message.file.name)}"></a>`;
  } else if (message.type === "video") {
    content = `<video class="message-file" src="${escapeHtml(message.file.path)}" controls></video>`;
  } else if (message.type === "audio") {
    content = `<audio controls src="${escapeHtml(message.file.path)}"></audio>`;
  } else {
    content = `<a class="file-link" href="${escapeHtml(message.file.path)}" download="${escapeHtml(message.file.name)}">📎 ${escapeHtml(message.file.name)}</a>`;
  }
  const time = new Date(message.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const row = document.createElement("div");
  row.className = `message-row ${mine ? "mine" : ""}`;
  row.dataset.messageId = message.id;
  row.innerHTML = `
    <div class="message">
      ${!mine ? `<span class="message-name">${escapeHtml(message.senderName)}</span>` : ""}
      ${content}
      ${message.type !== "deleted" ? `<span class="message-time">${time}</span>` : ""}
    </div>`;
  row.addEventListener("contextmenu", event => openMessageMenu(event, message, mine));
  $("#messages").appendChild(row);
}

function openMessageMenu(event, message, mine) {
  event.preventDefault();
  if (message.type === "deleted") return;
  const menu = $("#contextMenu");
  menu.innerHTML = `<button data-delete="me">Delete for me</button>${mine ? '<button data-delete="everyone">Delete for everyone</button>' : ""}`;
  menu.style.left = `${Math.min(event.clientX, window.innerWidth - 190)}px`;
  menu.style.top = `${Math.min(event.clientY, window.innerHeight - 100)}px`;
  menu.hidden = false;
  menu.querySelectorAll("button").forEach(button => button.onclick = async () => {
    menu.hidden = true;
    try {
      await api(`/api/messages/${message.id}?scope=${button.dataset.delete}`, { method: "DELETE" });
      if (button.dataset.delete === "me") document.querySelector(`[data-message-id="${message.id}"]`)?.remove();
    } catch (error) {
      alert(error.message);
    }
  });
}
document.addEventListener("click", () => $("#contextMenu").hidden = true);

async function sendText() {
  const input = $("#messageInput");
  const text = input.value.trim();
  if (!text || !activeUser) return;
  socket.emit("message:send", { receiverId: activeUser.id, type: "text", text });
  input.value = "";
  socket.emit("chat:typing", { receiverId: activeUser.id, typing: false });
}
$("#sendButton").addEventListener("click", sendText);
$("#messageInput").addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    sendText();
  }
});
$("#messageInput").addEventListener("input", () => {
  if (!activeUser) return;
  socket.emit("chat:typing", { receiverId: activeUser.id, typing: true });
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => socket.emit("chat:typing", { receiverId: activeUser.id, typing: false }), 1200);
});
$("#emojiButton").addEventListener("click", () => {
  $("#messageInput").value += " 😊";
  $("#messageInput").focus();
});

$("#fileInput").addEventListener("change", async event => {
  const file = event.target.files[0];
  if (!file || !activeUser) return;
  let category = "files";
  let type = "file";
  if (file.type.startsWith("image/")) { category = "sawir"; type = "image"; }
  else if (file.type.startsWith("video/")) { category = "video"; type = "video"; }
  else if (file.type.startsWith("audio/")) { category = "audio"; type = "audio"; }
  const form = new FormData();
  form.append("file", file);
  try {
    const uploaded = await api(`/api/upload/${category}`, { method: "POST", body: form });
    socket.emit("message:send", { receiverId: activeUser.id, type, file: uploaded });
  } catch (error) {
    alert(error.message);
  }
  event.target.value = "";
});

$("#profileButton").addEventListener("click", openProfile);
$("#logoutButton").addEventListener("click", () => {
  localStorage.removeItem("connectchat_token");
  location.reload();
});

function openProfile() {
  $("#profileName").value = me.displayName;
  $("#profileUsername").value = me.username;
  $("#profileBio").value = me.bio || "";
  $("#profileMessage").textContent = "";
  $("#profileMessage").className = "form-message";
  $("#relayOnlyTest").checked = localStorage.getItem("connectchat_relay_only") === "true";
  setImage($("#profilePreview"), me);
  $("#profileModal").hidden = false;
}
document.querySelector("[data-close-profile]").addEventListener("click", () => $("#profileModal").hidden = true);
$("#relayOnlyTest").addEventListener("change", event => {
  localStorage.setItem("connectchat_relay_only", String(event.target.checked));
});
$("#saveProfile").addEventListener("click", async () => {
  const message = $("#profileMessage");
  message.textContent = "";
  message.className = "form-message";
  try {
    const result = await api("/api/profile", {
      method: "PUT",
      body: JSON.stringify({
        displayName: $("#profileName").value,
        username: $("#profileUsername").value,
        bio: $("#profileBio").value
      })
    });
    me = result.user;
    if (result.token) {
      token = result.token;
      localStorage.setItem("connectchat_token", token);
      socket.auth = { token };
      socket.disconnect().connect();
    }
    setImage($("#profileButton"), me);
    await refreshUsers();
    message.textContent = "Profile-ka waa la kaydiyay.";
    message.classList.add("success");
    setTimeout(() => { $("#profileModal").hidden = true; }, 700);
  } catch (error) {
    message.textContent = error.message;
    message.classList.add("error");
  }
});
$("#passwordForm").addEventListener("submit", async event => {
  event.preventDefault();
  $("#passwordMessage").textContent = "";
  try {
    await api("/api/password", {
      method: "POST",
      body: JSON.stringify({
        currentPassword: $("#currentPassword").value,
        newPassword: $("#newPassword").value
      })
    });
    $("#passwordForm").reset();
    $("#passwordMessage").classList.remove("error");
    $("#passwordMessage").textContent = "Password updated successfully.";
  } catch (error) {
    $("#passwordMessage").classList.add("error");
    $("#passwordMessage").textContent = error.message;
  }
});
$("#profileFile").addEventListener("change", async event => {
  const file = event.target.files[0];
  if (!file) return;
  const form = new FormData();
  form.append("file", file);
  try {
    const data = await api("/api/upload/profile", { method: "POST", body: form });
    me = data.user;
    setImage($("#profileButton"), me);
    setImage($("#profilePreview"), me);
  } catch (error) {
    alert(error.message);
  }
});

async function getCallIceServers() {
  const iceServers = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
  const turn = await api("/api/turn-credentials");
  if (turn.turnConfigured && turn.urls?.length) {
    iceServers.push({ urls: turn.urls, username: turn.username, credential: turn.credential });
    $("#callNotice").textContent = "";
  } else {
    $("#callNotice").textContent = "TURN lama habayn. Wicitaannadu waxay ku xirmi karaan oo keliya shabakadaha taageera xiriirka tooska ah.";
  }
  return { iceServers, turnConfigured: Boolean(turn.turnConfigured && turn.urls?.length) };
}

async function createPeerConnection(callId) {
  const config = await getCallIceServers();
  const relayOnly = localStorage.getItem("connectchat_relay_only") === "true";
  const pc = new RTCPeerConnection({
    iceServers: config.iceServers,
    iceTransportPolicy: relayOnly ? "relay" : "all"
  });
  if (relayOnly && !config.turnConfigured) {
    $("#callNotice").textContent = "Relay-only test waa la doortay, laakiin TURN server lama habayn.";
  } else if (relayOnly) {
    $("#callNotice").textContent = "TURN relay-only test ayaa socda…";
  }
  const peerId = activeCall?.peerId || incomingCall?.senderId;
  pc.onicecandidate = event => {
    if (event.candidate && peerId) {
      socket.emit("call:ice", { receiverId: peerId, candidate: event.candidate, callId });
    }
  };
  pc.ontrack = event => {
    $("#remoteVideo").srcObject = event.streams[0];
    $("#remoteFallback").hidden = true;
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected") {
      pc.getStats().then(stats => {
        const selectedPair = [...stats.values()].find(item =>
          item.type === "candidate-pair" && item.state === "succeeded" && (item.selected || item.nominated)
        );
        const localCandidate = selectedPair && stats.get(selectedPair.localCandidateId);
        const remoteCandidate = selectedPair && stats.get(selectedPair.remoteCandidateId);
        const usedRelay = localCandidate?.candidateType === "relay" || remoteCandidate?.candidateType === "relay";
        $("#callNotice").textContent = usedRelay
          ? "Wicitaanku wuxuu marayaa TURN relay."
          : "Wicitaanku wuu xirmay; xiriirku ma adeegsan TURN relay.";
      }).catch(error => {
        $("#callNotice").textContent = `Wicitaanku wuu xirmay, balse xogta waddada lama akhrin: ${error.message}`;
      });
    }
    if (pc.connectionState === "failed") {
      $("#callNotice").textContent = "Wicitaanku wuu fashilmay. Hubi in TURN server-ku socdo oo firewall-ku furan yahay.";
      setTimeout(() => {
        if (peerConnection === pc) endCallUI("Call ended", false);
      }, 3500);
    } else if (pc.connectionState === "closed") {
      endCallUI("Call ended", false);
    }
  };
  return pc;
}

async function startCall(callType) {
  if (!activeUser) return;
  const callId = crypto.randomUUID();
  activeCall = { callId, peerId: activeUser.id, callType };
  incomingCall = null;
  pendingIceCandidates = [];
  try {
    peerConnection = await createPeerConnection(callId);
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: callType === "video" });
    localStream.getTracks().forEach(track => peerConnection.addTrack(track, localStream));
    $("#localVideo").srcObject = localStream;
    $("#localVideo").hidden = callType !== "video";
    $("#activeCall").hidden = false;
    $("#callName").textContent = activeUser.displayName;
    setImage($("#callAvatar"), activeUser);
    const offer = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offer);
    socket.emit("call:offer", { receiverId: activeUser.id, callType, offer, callId });
  } catch (error) {
    endCallUI();
    alert(`Wicitaanka lama bilaabi karin: ${error.message}`);
  }
}

$("#voiceCall").addEventListener("click", () => startCall("voice"));
$("#videoCall").addEventListener("click", () => startCall("video"));

async function handleIncomingCall(data) {
  incomingCall = data;
  const caller = users.find(u => u.id === data.senderId);
  $("#incomingTitle").textContent = data.callType === "video" ? "Incoming video call" : "Incoming voice call";
  $("#incomingSubtitle").textContent = caller?.displayName || "Unknown caller";
  setImage($("#incomingAvatar"), caller);
  $("#incomingCall").hidden = false;
}

$("#rejectCall").addEventListener("click", () => {
  if (incomingCall) socket.emit("call:reject", { receiverId: incomingCall.senderId, callId: incomingCall.callId });
  incomingCall = null;
  $("#incomingCall").hidden = true;
});

$("#acceptCall").addEventListener("click", async () => {
  if (!incomingCall) return;
  const call = incomingCall;
  activeCall = { callId: call.callId, peerId: call.senderId, callType: call.callType };
  incomingCall = null;
  pendingIceCandidates = [];
  $("#incomingCall").hidden = true;
  try {
    peerConnection = await createPeerConnection(call.callId);
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: call.callType === "video" });
    localStream.getTracks().forEach(track => peerConnection.addTrack(track, localStream));
    $("#localVideo").srcObject = localStream;
    $("#localVideo").hidden = call.callType !== "video";
    $("#activeCall").hidden = false;
    const caller = users.find(u => u.id === call.senderId);
    $("#callName").textContent = caller?.displayName || "Caller";
    setImage($("#callAvatar"), caller);
    await peerConnection.setRemoteDescription(new RTCSessionDescription(call.offer));
    await flushPendingIceCandidates();
    const answer = await peerConnection.createAnswer();
    await peerConnection.setLocalDescription(answer);
    socket.emit("call:answer", { receiverId: call.senderId, answer, callId: call.callId });
  } catch (error) {
    socket.emit("call:reject", { receiverId: call.senderId, callId: call.callId });
    endCallUI(undefined, false);
    alert(`Wicitaanka lama aqbali karin: ${error.message}`);
  }
});

async function handleCallAnswered(data) {
  if (!activeCall || data.callId !== activeCall.callId || !peerConnection) return;
  try {
    await peerConnection.setRemoteDescription(new RTCSessionDescription(data.answer));
    await flushPendingIceCandidates();
  } catch (error) {
    console.error("Could not apply call answer", error);
    endCallUI("Call ended");
    alert(`Jawaabta wicitaanka lama aqbali karin: ${error.message}`);
  }
}

async function handleRemoteIce(event) {
  if (!event?.candidate) return;
  const expectedPeer = activeCall?.peerId || incomingCall?.senderId;
  const expectedCall = activeCall?.callId || incomingCall?.callId;
  if (event.senderId !== expectedPeer || event.callId !== expectedCall) return;
  if (!peerConnection?.remoteDescription) {
    pendingIceCandidates.push(event.candidate);
    return;
  }
  try {
    await peerConnection.addIceCandidate(new RTCIceCandidate(event.candidate));
  } catch (error) {
    console.error("Could not add remote ICE candidate", error);
  }
}

async function flushPendingIceCandidates() {
  const candidates = pendingIceCandidates;
  pendingIceCandidates = [];
  for (const candidate of candidates) {
    try {
      await peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (error) {
      console.error("Could not add queued ICE candidate", error);
    }
  }
}

function endCallUI(message, notifyPeer = true) {
  if (notifyPeer && activeCall) socket.emit("call:end", { receiverId: activeCall.peerId, callId: activeCall.callId });
  peerConnection?.close();
  localStream?.getTracks().forEach(track => track.stop());
  peerConnection = null;
  localStream = null;
  activeCall = null;
  incomingCall = null;
  pendingIceCandidates = [];
  $("#remoteVideo").srcObject = null;
  $("#localVideo").srcObject = null;
  $("#remoteFallback").hidden = false;
  $("#activeCall").hidden = true;
  $("#incomingCall").hidden = true;
  if (message && message !== "Call ended") console.info(message);
}
$("#endCall").addEventListener("click", () => endCallUI("Call ended"));

$("#muteMic").addEventListener("click", event => {
  const track = localStream?.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  event.currentTarget.classList.toggle("off", !track.enabled);
});
$("#toggleCamera").addEventListener("click", event => {
  const track = localStream?.getVideoTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  event.currentTarget.classList.toggle("off", !track.enabled);
});

async function restoreSession() {
  if (!token) return;
  try {
    const user = await api("/api/me");
    await startApp(user);
  } catch {
    localStorage.removeItem("connectchat_token");
    token = null;
  }
}

restoreSession();
