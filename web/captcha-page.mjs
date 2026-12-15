const form = document.querySelector('#verification');
const button = document.querySelector('#start');
const status = document.querySelector('#status');
const loginForm = document.querySelector('#sms-login');
const loginButton = document.querySelector('#login');
const codeInput = document.querySelector('#code');
const phoneForm = document.querySelector('#phone-form');
const phoneInput = document.querySelector('#phone-input');
const account = document.querySelector('#account');
const phoneLabel = document.querySelector('#phone');
const setupForm = document.querySelector('#account-setup');
const agreementsRoot = document.querySelector('#agreements');
const createKeyButton = document.querySelector('#create-key');
const pageTitle = document.querySelector('#page-title');
const registrationLink = document.querySelector('#registration-link');
const registrationAnchor = document.querySelector('#registration-anchor');
let config;
let agreements = [];

function showLoggedIn() {
  status.textContent = config?.setupRequired ? '登录成功，可以返回 Magpie' : '登录成功，会话已保存';
  button.disabled = true;
  loginButton.disabled = true;
  codeInput.value = '';
  codeInput.disabled = true;
  form.hidden = true;
  loginForm.hidden = true;
  phoneForm.hidden = true;
  setupForm.hidden = true;
}

function updateConsent() {
  createKeyButton.disabled = agreements.length > 0 &&
    agreementsRoot.querySelectorAll('input[type=checkbox]:checked').length !== agreements.length;
}

function showSetup(currentAgreements) {
  agreements = currentAgreements;
  agreementsRoot.replaceChildren();
  for (const agreement of agreements) {
    const row = document.createElement('div');
    row.className = 'agreement';
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.name = agreement.key;
    const link = document.createElement('a');
    link.href = agreement.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = `阅读《${agreement.title}》`;
    label.append(checkbox, `我已阅读并同意《${agreement.title}》（${agreement.version}）`);
    row.append(label, link);
    agreementsRoot.append(row);
    checkbox.addEventListener('change', updateConsent);
  }
  form.hidden = true;
  loginForm.hidden = true;
  phoneForm.hidden = true;
  setupForm.hidden = false;
  createKeyButton.disabled = agreements.length > 0;
  status.textContent = agreements.length ? '请阅读并同意当前协议后创建密钥' : '当前无待确认协议';
  agreementsRoot.querySelector('input')?.focus();
}

const sdk = new Promise((resolve, reject) => {
  const script = document.createElement('script');
  script.src = 'https://turing.captcha.qcloud.com/TJCaptcha.js';
  script.onload = resolve;
  script.onerror = () => reject(new Error('请重新加载验证码组件'));
  document.head.append(script);
});

async function readResult(response) {
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.message);
    error.result = result;
    throw error;
  }
  return result;
}

async function readAgreements() {
  return fetch('/agreements').then(readResult).then(result => result.agreements);
}

try {
  const [settings, state] = await Promise.all([
    fetch('/config').then(readResult),
    fetch('/status').then(readResult),
  ]);
  config = { ...settings, setupRequired: state.setupRequired };
  if (config.registrationUrl) {
    document.title = '注册并登录';
    pageTitle.textContent = document.title;
    loginButton.textContent = '注册并登录';
    registrationAnchor.href = config.registrationUrl;
    registrationLink.hidden = false;
    status.textContent = '正在加载注册验证组件';
  }
  await sdk;
  if (config.phone) {
    phoneLabel.textContent = config.phone;
    phoneInput.value = config.phone;
    phoneInput.readOnly = true;
  } else {
    account.hidden = true;
    phoneForm.hidden = false;
    form.hidden = true;
    loginForm.hidden = true;
    status.textContent = '请输入手机号';
  }
  if (state.setupComplete || (!state.setupRequired && state.authenticated)) {
    showLoggedIn();
  } else if (state.loginAuthenticated) {
    showSetup(await readAgreements());
  } else {
    button.disabled = false;
    if (state.codeSent) status.textContent = '请输入短信验证码';
  }
} catch (error) {
  status.textContent = error.message;
  button.textContent = '重新加载';
  button.disabled = false;
}

function retry(message) {
  status.textContent = message;
  button.disabled = false;
  button.focus();
}

phoneForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = phoneForm.querySelector('button');
  submit.disabled = true;
  try {
    const result = await fetch('/phone', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: phoneInput.value.trim() }),
    }).then(readResult);
    phoneLabel.textContent = result.phone;
    account.hidden = false;
    phoneInput.readOnly = true;
    phoneForm.hidden = true;
    form.hidden = false;
    loginForm.hidden = false;
    button.disabled = false;
    status.textContent = '';
    button.focus();
  } catch (error) {
    status.textContent = error.message;
    submit.disabled = false;
    phoneInput.focus();
  }
});

loginForm.addEventListener('submit', async event => {
  event.preventDefault();
  loginButton.disabled = true;
  status.textContent = '正在登录';
  try {
    const result = await fetch('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: codeInput.value.trim() }),
    }).then(readResult);
    if (result.agreements) showSetup(result.agreements);
    else showLoggedIn();
  } catch (error) {
    status.textContent = error.message;
    loginButton.disabled = false;
    codeInput.focus();
  }
});

setupForm.addEventListener('submit', async event => {
  event.preventDefault();
  updateConsent();
  if (createKeyButton.disabled) return;
  createKeyButton.disabled = true;
  status.textContent = '正在设置模型网关密钥';
  try {
    await fetch('/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agreements: agreements.map(({ key, version }) => ({ key, version })) }),
    }).then(readResult);
    showLoggedIn();
  } catch (error) {
    if (error.result?.agreements) showSetup(error.result.agreements);
    else createKeyButton.disabled = false;
    status.textContent = error.message;
  }
});

form.addEventListener('submit', event => {
  event.preventDefault();
  if (!config || !window.TencentCaptcha) {
    location.reload();
    return;
  }
  button.disabled = true;
  status.textContent = '等待完成验证';
  try {
    const captcha = new window.TencentCaptcha(String(config.captchaAppId), async proof => {
      if (proof.ret !== 0 || proof.errorCode) {
        retry(proof.errorMessage || '验证已取消，可重新开始');
        return;
      }
      status.textContent = '正在请求短信验证码';
      try {
        await fetch('/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ret: proof.ret, ticket: proof.ticket, randstr: proof.randstr }),
        }).then(readResult);
        status.textContent = '服务端已受理发码，请填写短信验证码';
        codeInput.focus();
      } catch (error) {
        retry(error.message);
      }
    }, { userLanguage: 'zh-cn', aidEncrypted: config.signAppIdStr });
    captcha.show();
  } catch (error) {
    retry(error.message);
  }
});
