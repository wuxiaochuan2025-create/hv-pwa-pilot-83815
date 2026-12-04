(() => {
  const find = id => document.getElementById(id);
  const status = find('status');
  const invitation = find('invitation');
  const locked = ['send', 'query', 'subscribe'].map(find);
  const config = window.pilotConfig;
  const scope = new URL('./', location.href);
  const noticeId = /^[a-zA-Z0-9_-]{1,128}$/;
  let worker;
  let session;
  let draft;
  let busy = false;
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then(registration => { worker = registration; })
      .catch(() => {});
  }

  async function deviceRecord(mode, name, value) {
    const request = indexedDB.open('hv-83812-manual-device', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('state');
    const db = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const transaction = db.transaction('state', mode);
      const finished = new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error);
      });
      const store = transaction.objectStore('state');
      const operation = mode === 'readonly' ? store.get(name) : value === undefined ? store.delete(name) : store.put(value, name);
      await finished;
      return operation.result;
    } finally {
      db.close();
    }
  }

  function broker() {
    const url = new URL(config.brokerUrl);
    if (url.protocol !== 'wss:' || url.username || url.password || url.hash || url.search) throw Error('Invalid pilot broker');
    return url.href;
  }

  async function connect(credential) {
    const client = await mqtt.connectAsync(broker(), {
      username: credential.username, password: credential.password,
      protocolVersion: 4, reconnectPeriod: 0, connectTimeout: 4000, clean: true,
    });
    client.on('error', () => {});
    try {
      const [subscription] = await client.subscribeAsync(credential.reply, { qos: 1 });
      if (subscription.qos !== 1) throw Error('MQTT reply topic not granted');
      return { client, credential };
    } catch (error) {
      await client.endAsync(true);
      throw error;
    }
  }

  function call(connection, op, args = {}) {
    const { client, credential } = connection;
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      function finish(result, error) {
        clearTimeout(timer);
        client.off('message', receive);
        if (error) reject(error);
        else resolve(result);
      }
      function receive(topic, payload) {
        if (topic !== credential.reply) return;
        try {
          const frame = JSON.parse(payload.toString());
          if (frame.id === id) finish(frame.result);
        } catch { finish(null, Error('Invalid broker reply')); }
      }
      const timer = setTimeout(() => finish(null, Error('Windows business receipt timeout')), 5000);
      client.on('message', receive);
      client.publish(credential.request, JSON.stringify({ id, op, args }), { qos: 1 }, error => {
        if (error) finish(null, error);
      });
    });
  }

  function updateControls() {
    for (const button of locked) button.disabled = busy || !session?.client.connected;
    find('pair').disabled = busy || !config?.brokerUrl;
    find('resume').disabled = busy || !config?.brokerUrl;
  }

  async function resetSession() {
    const previous = session;
    session = null;
    draft = null;
    find('messages').replaceChildren();
    if (previous) await previous.client.endAsync(true);
  }

  function clearInvitation() {
    invitation.value = '';
    invitation.focus();
  }

  function parseInvitation(raw) {
    const record = JSON.parse(raw);
    if (!record || Object.keys(record).sort().join(',') !== 'password,reply,request,username' ||
        !Object.values(record).every(value => typeof value === 'string' && value.length > 0 && value.length <= 300)) {
      throw Error('Malformed invitation');
    }
    return record;
  }

  async function beginPair() {
    const raw = invitation.value.trim();
    clearInvitation();
    const credential = parseInvitation(raw);
    await resetSession();
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const pairing = await connect(credential);
    try {
      const claim = await call(pairing, 'confirm', { key: await crypto.subtle.exportKey('jwk', keys.publicKey) });
      if (claim.status !== 201) throw Error('Pairing rejected');
      await deviceRecord('readwrite', 'subscription');
      await deviceRecord('readwrite', 'current', { broker: broker(), renewal: claim.renewal, key: keys.privateKey });
      session = await connect(claim.access);
    } finally {
      await pairing.client.endAsync(true);
    }
    status.textContent = '配对完成';
  }

  function base64url(bytes) {
    return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  }

  async function resume() {
    await resetSession();
    const record = await deviceRecord('readonly', 'current');
    if (!record || record.broker !== broker()) throw Error('Pairing required for this broker');
    const renewal = await connect(record.renewal);
    try {
      const current = await call(renewal, 'challenge');
      if (current.status !== 200) throw Error('Renewal challenge denied');
      const challenge = new TextEncoder().encode(JSON.stringify(['hv-83810-renew-v1', record.renewal.username, current.challenge]));
      const signature = base64url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, record.key, challenge));
      const rotated = await call(renewal, 'renew', { challenge: current.challenge, signature });
      if (rotated.status !== 200) throw Error('Renewal denied');
      session = await connect(rotated.access);
    } finally {
      await renewal.client.endAsync(true);
    }
    status.textContent = '连接已恢复';
  }

  async function send() {
    const content = find('draft').value.trim();
    if (!content) { status.textContent = '请输入文字'; return; }
    if (draft?.content !== content) draft = { content, key: crypto.randomUUID() };
    const receipt = await call(session, 'send', draft);
    if (receipt.status !== 200 || !noticeId.test(receipt.id)) throw Error('Windows business receipt rejected');
    find('draft').value = '';
    draft = undefined;
    status.textContent = 'Windows 已确认';
  }

  async function query() {
    const result = await call(session, 'list', { cursor: 0 });
    if (result.status !== 200 || !noticeId.test(result.conversationId) || !Array.isArray(result.items)) throw Error('Query rejected');
    const conversation = result.conversationId;
    const deepLink = new URL(location.href).searchParams.get('conversation');
    find('messages').replaceChildren();
    if (deepLink !== null && deepLink !== conversation) {
      status.textContent = '会话不可用';
      return;
    }
    for (const item of result.items) {
      const row = document.createElement('li');
      row.textContent = item.content;
      find('messages').append(row);
    }
    status.textContent = '查询完成';
  }

  async function subscribe() {
    if (!worker?.pushManager || !globalThis.Notification || !config.vapidPublicKey) {
      status.textContent = '当前环境无法订阅通知';
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') { status.textContent = '通知权限未开启'; return; }
    const key = Uint8Array.from(atob(config.vapidPublicKey.replaceAll('-', '+').replaceAll('_', '/')), value => value.charCodeAt(0));
    const subscription = await worker.pushManager.getSubscription() ?? await worker.pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: key,
    });
    const result = await call(session, 'push-register', { subscription: subscription.toJSON(), scope: scope.href });
    const registered = result.status === 200 || result.status === 201;
    if (!registered || typeof result.subscriptionId !== 'string' || !noticeId.test(result.subscriptionId)) {
      throw Error('Subscription refused');
    }
    await deviceRecord('readwrite', 'subscription', result.subscriptionId);
    status.textContent = '试测通知已订阅';
  }

  function handle(button, operation, failure) {
    find(button).addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      updateControls();
      try {
        await operation();
      } catch {
        status.textContent = failure;
      } finally {
        busy = false;
        updateControls();
      }
    });
  }
  find('clear').addEventListener('click', clearInvitation);
  handle('pair', beginPair, '配对失败，请检查邀请或联系试测管理员');
  handle('resume', resume, '恢复失败，请检查网络或重新配对');
  handle('send', send, '发送未获确认，可重试');
  handle('query', query, '查询失败，可重试');
  handle('subscribe', subscribe, '通知订阅失败，可重试');
  updateControls();
  if (!config?.brokerUrl) status.textContent = '等待配置独立试测入口';
})();
