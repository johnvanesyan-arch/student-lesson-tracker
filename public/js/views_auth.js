import { api, login } from "./api.js";
import { auth, sendPasswordResetEmail } from "./firebase.js";
import { esc, toast } from "./util.js";

function fieldHtml(id, label, type, extra) {
  return '<div class="field"><label for="' + id + '">' + esc(label) + '</label>' +
    '<input id="' + id + '" type="' + type + '" ' + (extra || "") + "></div>";
}

function authShell(inner) {
  return '<div class="auth"><div class="panel">' + inner + "</div></div>";
}

function showError(form, message) {
  let box = form.querySelector(".err");
  if (!box) {
    box = document.createElement("div");
    box.className = "err";
    form.prepend(box);
  }
  box.textContent = message;
  box.hidden = false;
}

export async function renderAuth(root, boot) {
  let needsTutor = false;
  try {
    needsTutor = (await api("GET", "/api/bootstrap")).needsTutor;
  } catch (e) {
    // Plain words, and a way out: the student is not left staring at a dead screen.
    root.innerHTML = authShell('<h1>Cannot reach the server</h1>' +
      '<p class="lead">Check your connection and try again.</p>' +
      '<button class="btn primary" data-act="restart">Try again</button>');
    return;
  }

  if (needsTutor) {
    root.innerHTML = authShell(
      "<h1>Create your tutor account</h1>" +
      '<p class="lead">This is the first run. Your students will get their own accounts later, through invite links.</p>' +
      '<form id="setupForm" novalidate>' +
        fieldHtml("sName", "Your name", "text", 'maxlength="80" autocomplete="name"') +
        fieldHtml("sEmail", "Email", "email", 'autocomplete="email"') +
        fieldHtml("sPassword", "Password (8+ characters)", "password", 'autocomplete="new-password"') +
        '<button type="submit" class="btn primary block">Create account</button>' +
      "</form>"
    );
    root.querySelector("#setupForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = root.querySelector("#sName").value.trim();
      const email = root.querySelector("#sEmail").value.trim();
      const password = root.querySelector("#sPassword").value;
      if (!name || !email || password.length < 8) {
        return showError(e.target, "Enter your name, email and a password of at least 8 characters.");
      }
      try {
        await api("POST", "/api/bootstrap", { name: name, email: email, password: password });
        await login(email, password);
        toast("Welcome, " + name);
        boot();
      } catch (err) {
        showError(e.target, err.message);
      }
    });
    return;
  }

  root.innerHTML = authShell(
    "<h1>Sign in</h1>" +
    '<p class="lead">Students sign in with the email and password they chose from their invite link.</p>' +
    '<form id="loginForm" novalidate>' +
      fieldHtml("lEmail", "Email", "email", 'autocomplete="email"') +
      fieldHtml("lPassword", "Password", "password", 'autocomplete="current-password"') +
      '<button type="submit" class="btn primary block">Sign in</button>' +
    "</form>" +
    '<button type="button" class="linkish" id="forgotBtn" style="margin-top:14px">Forgot your password?</button>' +
    '<form id="resetForm" novalidate hidden>' +
      '<p class="hint" style="margin:14px 0 8px">Enter your email and we will send you a link to choose a new password.</p>' +
      fieldHtml("fEmail", "Email", "email", 'autocomplete="email"') +
      '<button type="submit" class="btn block">Send reset link</button>' +
      '<p id="resetMsg" class="note" style="margin-top:10px" hidden></p>' +
    "</form>"
  );
  root.querySelector("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = root.querySelector("#lEmail").value.trim();
    const password = root.querySelector("#lPassword").value;
    if (!email || !password) return showError(e.target, "Enter your email and password.");
    try {
      await login(email, password);
      boot();
    } catch (err) {
      showError(e.target, "Wrong email or password.");
    }
  });

  const forgotBtn = root.querySelector("#forgotBtn");
  const resetForm = root.querySelector("#resetForm");
  forgotBtn.addEventListener("click", () => {
    resetForm.hidden = false;
    forgotBtn.hidden = true;
    const typed = root.querySelector("#lEmail").value.trim();
    if (typed) root.querySelector("#fEmail").value = typed;
  });
  resetForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = root.querySelector("#fEmail").value.trim();
    if (!email) return showError(e.target, "Enter your email address.");
    try {
      await sendPasswordResetEmail(auth, email);
      const msg = root.querySelector("#resetMsg");
      msg.textContent = "If that email has an account, a reset link is on its way. Check the inbox and the spam folder.";
      msg.hidden = false;
    } catch (err) {
      showError(e.target, "Could not send the reset link. Check the email address and try again.");
    }
  });
}

export async function renderInvite(root, token, boot) {
  let info = null;
  try {
    info = await api("GET", "/api/invite/" + token);
  } catch (e) {
    info = null;
  }
  if (!info) {
    root.innerHTML = authShell(
      "<h1>Invite link not valid</h1>" +
      '<p class="lead">This link may have been used already. Ask your tutor for a new one, or sign in below.</p>' +
      '<a class="btn primary block" href="/">Go to sign in</a>'
    );
    return;
  }
  if (info.used) {
    root.innerHTML = authShell(
      "<h1>You already have an account</h1>" +
      '<p class="lead">This invite was already used. Sign in with your email and password.</p>' +
      '<a class="btn primary block" href="/">Go to sign in</a>'
    );
    return;
  }

  const heading = info.referred ? esc(info.referrer) + " invited you" : "Join " + esc(info.name);
  const lead = info.referred
    ? "Create your account to start your lessons. When your tutor adds a package of 10 lessons or more, you and the friend who invited you each get a free lesson."
    : "Create your account to see your lessons, how many lessons are left, and get reminders.";
  root.innerHTML = authShell(
    "<h1>" + heading + "</h1>" +
    '<p class="lead">' + lead + "</p>" +
    '<form id="regForm" novalidate>' +
      fieldHtml("rName", "Your name", "text", 'maxlength="80" value="' + esc(info.name) + '" autocomplete="name"') +
      fieldHtml("rEmail", "Email", "email", 'value="' + esc(info.email) + '" autocomplete="email"') +
      fieldHtml("rPassword", "Choose a password (8+ characters)", "password", 'autocomplete="new-password"') +
      '<button type="submit" class="btn primary block">Create my account</button>' +
    "</form>"
  );
  root.querySelector("#regForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = root.querySelector("#rName").value.trim();
    const email = root.querySelector("#rEmail").value.trim();
    const password = root.querySelector("#rPassword").value;
    if (!name || !email || password.length < 8) {
      return showError(e.target, "Enter your name, email and a password of at least 8 characters.");
    }
    try {
      await api("POST", "/api/invite/" + token + "/register", { name: name, email: email, password: password });
      await login(email, password);
      window.history.replaceState({}, "", "/");
      toast("Account created");
      boot();
    } catch (err) {
      showError(e.target, err.message);
    }
  });
}
