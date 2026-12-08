import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const USER_AGENT =
  'Android-7.1.1-1.0.0-ONEPLUS A3010-136-000000000000000 APP/xiaomi.smarthome APPV/62830';

const REGION_HOSTS = {
  cn: 'api.io.mi.com',
  de: 'de.api.io.mi.com',
  us: 'us.api.io.mi.com',
  sg: 'sg.api.io.mi.com',
  ru: 'ru.api.io.mi.com',
  i2: 'i2.api.io.mi.com',
  br: 'us.api.io.mi.com',
  ca: 'us.api.io.mi.com',
  gb: 'de.api.io.mi.com',
};

function rc4Drop1024(keyBuf, dataBuf) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + S[i] + keyBuf[i % keyBuf.length]) & 255;
    [S[i], S[j]] = [S[j], S[i]];
  }
  let i = 0;
  j = 0;
  for (let k = 0; k < 1024; k++) {
    i = (i + 1) & 255;
    j = (j + S[i]) & 255;
    [S[i], S[j]] = [S[j], S[i]];
  }
  const out = Buffer.alloc(dataBuf.length);
  for (let k = 0; k < dataBuf.length; k++) {
    i = (i + 1) & 255;
    j = (j + S[i]) & 255;
    [S[i], S[j]] = [S[j], S[i]];
    out[k] = dataBuf[k] ^ S[(S[i] + S[j]) & 255];
  }
  return out;
}

function signRc4(method, uri, params, ssecurity) {
  const nonceBytes = Buffer.concat([crypto.randomBytes(8), Buffer.alloc(4)]);
  nonceBytes.writeUInt32BE(Math.floor(Date.now() / 60000), 8);
  const nonce = nonceBytes.toString('base64');
  const signedNonce = crypto
    .createHash('sha256')
    .update(Buffer.concat([Buffer.from(ssecurity, 'base64'), nonceBytes]))
    .digest('base64');
  const keyBuf = Buffer.from(signedNonce, 'base64');

  const genSig = (p) => {
    const arr = [method, uri];
    for (const k of Object.keys(p).sort()) arr.push(`${k}=${p[k]}`);
    arr.push(signedNonce);
    return crypto.createHash('sha1').update(arr.join('&')).digest('base64');
  };

  let p = { ...params };
  p.rc4_hash__ = genSig(p);
  const enc = {};
  for (const [k, v] of Object.entries(p)) {
    enc[k] = rc4Drop1024(keyBuf, Buffer.from(String(v), 'utf8')).toString('base64');
  }
  enc.signature = genSig(enc);
  enc._nonce = nonce;
  enc.ssecurity = ssecurity;
  return { payload: enc, keyBuf };
}

function parseXiaomiJson(text) {
  const cleaned = text.startsWith('&&&START&&&') ? text.slice(11) : text;
  return JSON.parse(cleaned);
}

function extractCookies(res) {
  const out = {};
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const c of list) {
    const first = c.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) out[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
  }
  return out;
}

export function createXiaomiCloudPtz({ dataDir }) {
  const authFile = path.join(dataDir, 'ptz_auth.json');
  let session = null;
  let pendingLogin = null;

  const load = () => {
    try {
      if (fs.existsSync(authFile)) {
        session = JSON.parse(fs.readFileSync(authFile, 'utf8'));
      }
    } catch {
      session = null;
    }
  };

  const save = (next) => {
    session = next;
    if (next) {
      fs.writeFileSync(authFile, JSON.stringify(next, null, 2), { mode: 0o600 });
    } else if (fs.existsSync(authFile)) {
      fs.unlinkSync(authFile);
    }
  };

  load();

  const finishSts = async (location, ssecurity, userId, region) => {
    const stsRes = await fetch(location, {
      redirect: 'manual',
      headers: { 'User-Agent': USER_AGENT },
    });
    const cookies = extractCookies(stsRes);
    const serviceToken = cookies.serviceToken;
    if (!serviceToken) {
      throw new Error('Xiaomi STS redirect did not return serviceToken');
    }
    save({ userId: String(userId), ssecurity, serviceToken, region: region || 'de' });
    pendingLogin = null;
    return { ok: true, userId: String(userId), region: region || 'de' };
  };

  const login = async ({ username, password, region = 'de', captcha, verify }) => {
    if (captcha && pendingLogin) {
      // Re-submit credentials with captcha code
      const { sign, qs, deviceId, cookies, savedUser, savedPassHash, savedRegion } = pendingLogin;
      const body = new URLSearchParams({
        _json: 'true',
        callback: 'https://sts.api.io.mi.com/sts',
        sid: 'xiaomiio',
        qs,
        _sign: sign,
        user: savedUser,
        hash: savedPassHash,
        captCode: captcha,
      });
      const res = await fetch('https://account.xiaomi.com/pass/serviceLoginAuth2', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': USER_AGENT,
          Cookie: Object.entries({ ...cookies, sdkVersion: 'accountsdk-18.8.15', deviceId })
            .map(([k, v]) => `${k}=${v}`)
            .join('; '),
        },
        body: body.toString(),
      });
      const newCookies = { ...cookies, ...extractCookies(res) };
      const data = parseXiaomiJson(await res.text());
      return handleAuthResponse(data, {
        deviceId,
        cookies: newCookies,
        savedUser,
        savedPassHash,
        savedRegion,
      });
    }

    if (verify && pendingLogin?.notificationUrl) {
      // 2FA ticket verification
      const { cookies, savedRegion, verifyType, notificationUrl, context } = pendingLogin;
      const endpoint = verifyType === 'phone' ? 'verifyPhone' : 'verifyEmail';
      const flag = verifyType === 'phone' ? '4' : '8';
      const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
      const ticketRes = await fetch(
        `https://account.xiaomi.com/identity/auth/${endpoint}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': USER_AGENT,
            Referer: notificationUrl,
            Cookie: cookieHeader,
          },
          body: new URLSearchParams({
            _flag: flag,
            sid: 'xiaomiio',
            _json: 'true',
            context: context || '',
            ticket: verify,
            trust: 'true',
            _dc: String(Date.now()),
          }).toString(),
        }
      );
      const tData = parseXiaomiJson(await ticketRes.text());
      if (tData.code !== 0 || !tData.location) {
        return { step: 'verify', error: tData.desc || 'Invalid 2FA code' };
      }

      const followAuthChain = async (startUrl, followSkip = true) => {
        let url = startUrl;
        let jar = {};
        let foundSsecurity = '';
        for (let hop = 0; hop < 10; hop++) {
          const r = await fetch(url, {
            redirect: 'manual',
            headers: {
              'User-Agent': USER_AGENT,
              Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
            },
          });
          jar = { ...jar, ...extractCookies(r) };
          const pragma = r.headers.get('extension-pragma');
          if (pragma) {
            try {
              const p = JSON.parse(pragma);
              if (p.ssecurity) foundSsecurity = p.ssecurity;
            } catch {}
          }
          const loc = r.headers.get('location');
          if (!loc) break;
          url = new URL(loc, url).toString();
        }
        const finalUrl = new URL(url);
        const skipUrl = finalUrl.searchParams.get('skipUrl');
        if (followSkip && skipUrl) {
          const next = await followAuthChain(new URL(skipUrl, finalUrl).toString(), false);
          return {
            jar: { ...jar, ...next.jar },
            ssecurity: next.ssecurity || foundSsecurity,
          };
        }
        return { jar, ssecurity: foundSsecurity };
      };

      let { jar, ssecurity } = await followAuthChain(tData.location);
      let userId = jar.userId || pendingLogin.userId || '';
      let passToken = jar.passToken || '';
      let serviceToken = jar.serviceToken || '';

      if ((!serviceToken || !ssecurity) && userId && passToken) {
        const tokRes = await fetch('https://account.xiaomi.com/pass/serviceLogin?_json=true&sid=xiaomiio', {
          headers: {
            'User-Agent': USER_AGENT,
            Cookie: `userId=${userId}; passToken=${passToken}`,
          },
        });
        const tokData = parseXiaomiJson(await tokRes.text());
        if (tokData.ssecurity) ssecurity = tokData.ssecurity;
        if (tokData.location) {
          const sts = await followAuthChain(tokData.location, false);
          if (sts.jar.serviceToken) serviceToken = sts.jar.serviceToken;
          if (sts.ssecurity) ssecurity = sts.ssecurity;
        }
      }

      if (!serviceToken || !ssecurity || !userId) {
        throw new Error(`Could not complete 2FA STS flow (userId=${!!userId}, ssecurity=${!!ssecurity}, serviceToken=${!!serviceToken})`);
      }

      save({
        userId: String(userId),
        ssecurity,
        serviceToken,
        region: savedRegion,
      });
      pendingLogin = null;
      return { ok: true, userId: String(userId), region: savedRegion };
    }

    // Step 1: GET serviceLogin to obtain _sign and qs
    const deviceId = crypto.randomBytes(8).toString('hex');
    const step1 = await fetch(
      'https://account.xiaomi.com/pass/serviceLogin?sid=xiaomiio&_json=true',
      {
        headers: {
          'User-Agent': USER_AGENT,
          Cookie: `sdkVersion=accountsdk-18.8.15; deviceId=${deviceId}`,
        },
      }
    );
    const cookies1 = extractCookies(step1);
    const d1 = parseXiaomiJson(await step1.text());
    const sign = d1._sign;
    const qs = d1.qs || 'sid=xiaomiio&_json=true';
    const passHash = crypto.createHash('md5').update(password).digest('hex').toUpperCase();

    const body = new URLSearchParams({
      _json: 'true',
      callback: d1.callback || 'https://sts.api.io.mi.com/sts',
      sid: 'xiaomiio',
      qs,
      _sign: sign,
      user: username,
      hash: passHash,
    });

    const step2 = await fetch('https://account.xiaomi.com/pass/serviceLoginAuth2', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': USER_AGENT,
        Cookie: Object.entries({ ...cookies1, sdkVersion: 'accountsdk-18.8.15', deviceId })
          .map(([k, v]) => `${k}=${v}`)
          .join('; '),
      },
      body: body.toString(),
    });
    const cookies2 = { ...cookies1, ...extractCookies(step2) };
    const d2 = parseXiaomiJson(await step2.text());
    return handleAuthResponse(d2, {
      deviceId,
      cookies: cookies2,
      savedUser: username,
      savedPassHash: passHash,
      savedRegion: region,
      sign,
      qs,
    });
  };

  async function handleAuthResponse(d2, ctx) {
    if (d2.captchaUrl) {
      const capUrl = d2.captchaUrl.startsWith('http')
        ? d2.captchaUrl
        : `https://account.xiaomi.com${d2.captchaUrl}`;
      const capRes = await fetch(capUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          Cookie: Object.entries(ctx.cookies).map(([k, v]) => `${k}=${v}`).join('; '),
        },
      });
      const capCookies = extractCookies(capRes);
      const buf = Buffer.from(await capRes.arrayBuffer());
      pendingLogin = { ...ctx, cookies: { ...ctx.cookies, ...capCookies } };
      return {
        step: 'captcha',
        captcha: `data:image/png;base64,${buf.toString('base64')}`,
      };
    }

    if (d2.notificationUrl) {
      const listUrl = d2.notificationUrl.replace('/fe/service/identity/authStart', '/identity/list');
      const listRes = await fetch(listUrl, {
        headers: { 'User-Agent': USER_AGENT },
      });
      const listCookies = extractCookies(listRes);
      const identitySession = listCookies.identity_session || '';
      const listData = parseXiaomiJson(await listRes.text());
      const flag = String(listData.flag || 8);
      if (flag !== '4' && flag !== '8') {
        throw new Error(`Unsupported 2FA flag: ${flag}`);
      }
      const verifyName = flag === '4' ? 'Phone' : 'Email';

      // Step 2a: Initialize verification session & get masked email/phone
      const preRes = await fetch(
        `https://account.xiaomi.com/identity/auth/verify${verifyName}?_flag=${flag}&_json=true`,
        {
          headers: {
            'User-Agent': USER_AGENT,
            Cookie: `identity_session=${identitySession}`,
          },
        }
      );
      const preData = parseXiaomiJson(await preRes.text());

      // Step 2b: Trigger sendEmailTicket / sendPhoneTicket (exact go2rtc form params)
      const sendRes = await fetch(
        `https://account.xiaomi.com/identity/auth/send${verifyName}Ticket`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': USER_AGENT,
            Cookie: `identity_session=${identitySession}`,
          },
          body: new URLSearchParams({
            _json: 'true',
            icode: '',
            retry: '0',
          }).toString(),
        }
      );
      const sendData = parseXiaomiJson(await sendRes.text());
      if (sendData.code !== 0) {
        console.error('[PTZ-2FA] listData:', JSON.stringify(listData), 'preData:', JSON.stringify(preData), 'sendData:', JSON.stringify(sendData));
        throw new Error(sendData.desc || `Failed to send 2FA code (code ${sendData.code})`);
      }

      pendingLogin = {
        ...ctx,
        cookies: { ...ctx.cookies, identity_session: identitySession },
        notificationUrl: d2.notificationUrl,
        userId: d2.userId,
        ssecurity: d2.ssecurity,
        verifyType: flag === '4' ? 'phone' : 'email',
      };
      return {
        step: 'verify',
        verifyLabel: preData.maskedEmail || preData.maskedPhone || (flag === '4' ? 'SMS 2FA' : 'Email 2FA'),
      };
    }

    if (d2.code !== 0 || !d2.ssecurity || !d2.location) {
      throw new Error(d2.desc || `Xiaomi login failed (code ${d2.code})`);
    }

    return finishSts(d2.location, d2.ssecurity, d2.userId, ctx.savedRegion);
  }

  const callRpc = async ({ did, region, method, params }) => {
    if (!session?.ssecurity || !session?.serviceToken) {
      throw new Error('Xiaomi Cloud PTZ is not authenticated');
    }
    const host = REGION_HOSTS[region || session.region || 'de'] || 'de.api.io.mi.com';
    const uri = `/home/v2/rpc/${did}`;
    const rpcBody = { id: Math.floor(Math.random() * 90000) + 10000, method, params };
    const { payload, keyBuf } = signRc4(
      'POST',
      uri,
      { data: JSON.stringify(rpcBody) },
      session.ssecurity
    );

    const res = await fetch(`https://${host}/app${uri}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-xiaomi-protocal-flag-cli': 'PROTOCAL-HTTP2',
        'MIOT-ENCRYPT-ALGORITHM': 'ENCRYPT-RC4',
        'User-Agent': USER_AGENT,
        Cookie: `userId=${session.userId};serviceToken=${session.serviceToken};locale=en_US`,
      },
      body: new URLSearchParams(payload).toString(),
    });
    const txt = await res.text();
    if (!res.ok) {
      throw new Error(`Xiaomi Cloud HTTP ${res.status}: ${txt.slice(0, 120)}`);
    }
    const dec = rc4Drop1024(keyBuf, Buffer.from(txt, 'base64')).toString('utf8');
    const json = JSON.parse(dec);
    if (json.code !== 0) {
      throw new Error(`Xiaomi RPC error code=${json.code} (${json.message || 'unknown'})`);
    }
    return json.result;
  };

  // Map pan (-1..1), tilt (-1..1) to chuangmi.camera set_motor direction:
  // 0 = stop, 1 = up, 2 = down, 3 = left, 4 = right
  const moveCamera = async ({ did, region, pan = 0, tilt = 0, mode = 'relative' }) => {
    if (!did) throw new Error('Missing device did for PTZ');

    let dir = 0;
    if (mode !== 'stop') {
      if (Math.abs(pan) >= Math.abs(tilt) && Math.abs(pan) > 0) {
        dir = pan > 0 ? 4 : 3;
      } else if (Math.abs(tilt) > 0) {
        dir = tilt > 0 ? 1 : 2;
      }
    }

    if (dir === 0) {
      return callRpc({ did, region, method: 'set_motor', params: [0] });
    }

    const res = await callRpc({ did, region, method: 'set_motor', params: [dir] });
    if (mode === 'relative') {
      // Brief pulse then stop so RelativeMove nudges cleanly
      setTimeout(() => {
        callRpc({ did, region, method: 'set_motor', params: [0] }).catch(() => {});
      }, 350);
    }
    return res;
  };

  const getStatus = () => ({
    configured: !!(session?.ssecurity && session?.serviceToken),
    userId: session?.userId || null,
    region: session?.region || 'de',
  });

  const logout = () => save(null);

  return { login, logout, getStatus, moveCamera, callRpc };
}
