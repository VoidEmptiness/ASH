import { $, api } from "./utils.js";

const CACHE_KEY = "ash_user";

export const auth = {
  user: null,
  initialized: false,
};

let pendingResolve = null;

function cacheUser(user) {
  try {
    if (user) localStorage.setItem(CACHE_KEY, JSON.stringify(user));
    else localStorage.removeItem(CACHE_KEY);
  } catch {
  }
}

function cachedUser() {
  try {
    const user = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
    return user && Number.isInteger(user.id) ? user : null;
  } catch {
    return null;
  }
}

async function request(path, { method = "GET", body = null } = {}) {
  const response = await fetch(api(`auth/${path}`), {
    method,
    cache: "no-store",
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
  }
  if (!response.ok) {
    const detail = payload?.detail;
    throw new Error(typeof detail === "string" ? detail : `Ошибка ${response.status}`);
  }
  return payload || {};
}

function acceptUser(user) {
  auth.user = user;
  cacheUser(user);
  if (pendingResolve) {
    const resolve = pendingResolve;
    pendingResolve = null;
    resolve(user);
  }
  const screen = $("#auth-screen");
  if (screen) screen.hidden = true;
}

export async function fetchAuthStatus() {
  const payload = await request("status");
  auth.initialized = Boolean(payload.initialized);
  auth.user = payload.user || null;
  if (payload.user) cacheUser(payload.user);
  return payload;
}

export async function login(username, password) {
  const payload = await request("login", { method: "POST", body: { username, password } });
  auth.initialized = true;
  acceptUser(payload.user);
  return payload.user;
}

export async function register(username, password) {
  const payload = await request("register", { method: "POST", body: { username, password } });
  auth.initialized = true;
  acceptUser(payload.user);
  return payload.user;
}

export async function setup(username, password) {
  const payload = await request("setup", { method: "POST", body: { username, password } });
  auth.initialized = true;
  acceptUser(payload.user);
  return payload.user;
}

export async function logout() {
  try {
    await request("logout", { method: "POST" });
  } catch {
  }
  auth.user = null;
  pendingResolve = null;
  cacheUser(null);
}

function showScreen(mode, message = "") {
  const screen = $("#auth-screen");
  if (!screen) return;
  const initialized = auth.initialized;
  const form = $("#auth-form");
  form.dataset.mode = mode;
  const isSetup = mode === "setup";
  const isRegister = mode === "register";
  const needsConfirm = isSetup || isRegister;

  const content = {
    setup: {
      title: "Первый запуск",
      subtitle: "Создайте главный аккаунт — он получит id 0.",
      submit: "Создать главный аккаунт",
      switch: "",
    },
    login: {
      title: "Вход в ASH",
      subtitle: "Введите имя пользователя и пароль.",
      submit: "Войти",
      switch: initialized ? "Создать новый аккаунт" : "",
    },
    register: {
      title: "Новый аккаунт",
      subtitle: "Аккаунт получит следующий свободный id.",
      submit: "Зарегистрироваться",
      switch: "У меня уже есть аккаунт",
    },
  }[mode];

  $("#auth-title").textContent = content.title;
  $("#auth-subtitle").textContent = message || content.subtitle;
  $("#auth-submit").textContent = content.submit;
  $("#auth-confirm-row").hidden = !needsConfirm;
  const switchButton = $("#auth-switch");
  switchButton.hidden = !content.switch;
  switchButton.textContent = content.switch;
  const error = $("#auth-error");
  error.hidden = !message;
  error.textContent = message;
  $("#auth-password").autocomplete = isSetup || isRegister ? "new-password" : "current-password";
  screen.hidden = false;
  $("#auth-username").focus();
}

function setBusy(busy) {
  const button = $("#auth-submit");
  button.disabled = busy;
  button.dataset.busy = busy ? "1" : "";
}

function bindScreen() {
  const form = $("#auth-form");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const mode = form.dataset.mode || "login";
    const username = $("#auth-username").value.trim();
    const password = $("#auth-password").value;
    const confirm = $("#auth-confirm").value;
    const error = $("#auth-error");

    if (!username || !password) {
      error.hidden = false;
      error.textContent = "Заполните имя пользователя и пароль";
      return;
    }
    if (mode !== "login" && password !== confirm) {
      error.hidden = false;
      error.textContent = "Пароли не совпадают";
      return;
    }
    error.hidden = true;
    setBusy(true);
    try {
      const user =
        mode === "setup"
          ? await setup(username, password)
          : mode === "register"
            ? await register(username, password)
            : await login(username, password);
      form.reset();
      setBusy(false);
      acceptUser(user);
    } catch (err) {
      setBusy(false);
      error.hidden = false;
      error.textContent = err.message || "Не удалось войти";
    }
  });

  $("#auth-switch").addEventListener("click", () => {
    const mode = form.dataset.mode;
    showScreen(mode === "register" ? "login" : "register");
    $("#auth-password").value = "";
    $("#auth-confirm").value = "";
  });
}

export async function requireAuth() {
  bindScreen();
  let status = null;
  try {
    status = await fetchAuthStatus();
  } catch {
    const user = cachedUser();
    if (user) {
      auth.user = user;
      const screen = $("#auth-screen");
      if (screen) screen.hidden = true;
      return user;
    }
    auth.initialized = true;
    showScreen("login", "Сервер недоступен — подключитесь к ASH, чтобы войти.");
    return new Promise((resolve) => {
      pendingResolve = resolve;
    });
  }

  if (status.user) {
    acceptUser(status.user);
    return status.user;
  }

  showScreen(status.initialized ? "login" : "setup");
  return new Promise((resolve) => {
    pendingResolve = resolve;
  });
}
