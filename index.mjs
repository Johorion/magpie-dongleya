// magpie-dongleya — 将本机「懂了鸭」的 AI 模型反代成 magpie 供应商（OpenCode 供应商插件）
// 认证：本机 Chrome/Edge/Brave 登录态（Local Storage leveldb 抠 JWT）或粘贴 eureka_token。
// 请求：magpie 的 chat completions → 改写为懂了鸭 /api/v3/chat，SSE 事件流再转回 OpenAI 格式。
// 额度：/api/credits 读积分、下载额度、水印额度、蛋。签到：/api/credits/checkin。
import {
  ORIGIN,
  API_BASE,
  PROVIDER,
  MODELS_FALLBACK,
  scanLocalTokens,
  fetchMe,
  resolveToken,
  fetchModels,
  fetchCredits,
  doCheckin,
  maybeAutoCheckin,
  checkinStatePath,
  buildChatFetch,
  launchLoginBrowser,
  waitForLoginInProfile,
  cleanupLoginBrowser,
  logoutHint,
  recentLog,
  log,
} from './dongleya-core.mjs';

function successOf(s, meta) {
  return {
    type: 'success',
    access: String(s.accountId),
    refresh: '',
    expires: Number(s.exp) || undefined,
    accountId: String(s.accountId),
    ...(s.uid ? { uid: String(s.uid) } : {}),
    metadata: meta || { source: 'login' },
  };
}

function buildModels(fromApi) {
  const out = {};
  const list = Array.isArray(fromApi) && fromApi.length ? fromApi : MODELS_FALLBACK;
  for (const m of list) {
    const id = String((m && m.id) || '').trim();
    if (!id) continue;
    out[id] = {
      name: m.provider && m.provider !== 'Auto' ? `${id} · ${m.provider}` : id,
      limit: { context: 80000, output: 8000 },
      reasoning: Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length > 0,
      ...(Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length
        ? { variants: Object.fromEntries(m.reasoningEfforts.map((e) => [e, {}])) }
        : {}),
      tool_call: true,
      modalities: { input: ['text'] },
    };
  }
  return out;
}

const DongleyaPlugin = async ({ client, magpie, directory } = {}) => {
  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: '懂了鸭',
        npm: '@ai-sdk/openai-compatible',
        api: API_BASE,
        models: buildModels(null),
      };
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: 'oauth',
          label: '本机浏览器登录态（自动读取 Chrome/Edge/Brave）',
          async authorize() {
            return {
              url: '',
              method: 'auto',
              instructions:
                '自动扫描本机浏览器的 Local Storage，找出懂了鸭的登录态（eureka_token）。' +
                '请确保已在浏览器登录 dongleya.qq.com。',
              async callback() {
                let tok = null;
                try {
                  tok = await scanLocalTokens();
                } catch (e) {
                  log('scanLocalTokens failed: ' + ((e && e.message) || e));
                }
                if (!tok) {
                  return { type: 'failed', error: '未检测到懂了鸭登录态：请先在浏览器登录 dongleya.qq.com，再重试。' };
                }
                try {
                  const me = await fetchMe(tok.token);
                  return successOf(
                    { accountId: me.user.id, uid: me.user.id, exp: tok.exp },
                    { source: 'local', email: me.user.email, nickname: me.user.nickname, userId: me.user.id },
                  );
                } catch (e) {
                  return { type: 'failed', error: '登录态校验失败：' + ((e && e.message) || e) };
                }
              },
            };
          },
        },
        {
          type: 'oauth',
          label: '粘贴 eureka_token（浏览器 DevTools → Application → Local Storage）',
          prompts: [
            { type: 'text', key: 'token', message: 'eureka_token（eyJ 开头的 JWT）', placeholder: 'eyJhbGci...' },
          ],
          async authorize(inputs) {
            const raw = String((inputs && inputs.token) || '').trim();
            const m = raw.match(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/);
            if (!m) return { type: 'failed', error: '没找到 JWT：粘贴 eureka_token 的值，或以 eyJ 开头的整段 token。' };
            const token = m[0];
            let me = null;
            try {
              me = await fetchMe(token);
            } catch (e) {
              return { type: 'failed', error: 'token 校验失败：' + ((e && e.message) || e) };
            }
            let exp;
            try {
              exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).exp;
            } catch {}
            return {
              url: '',
              method: 'auto',
              instructions: 'token 校验通过。',
              async callback() {
                return successOf(
                  { accountId: me.user.id, uid: me.user.id, exp },
                  { source: 'paste', email: me.user.email, nickname: me.user.nickname, userId: me.user.id },
                );
              },
            };
          },
        },
        {
          type: 'oauth',
          label: '新开一个干净的浏览器登录（无登录态，扫码/手机号）',
          async authorize() {
            const handle = launchLoginBrowser(`${ORIGIN}/create`);
            if (!handle) {
              return {
                type: 'failed',
                error: '没找到 Chrome / Edge / Brave 可执行文件；请改用「粘贴 eureka_token」。',
              };
            }
            return {
              url: '',
              method: 'auto',
              instructions:
                `已新开一个独立的浏览器窗口（独立 profile，没有任何登录态）：${ORIGIN}/create\n` +
                '在那个窗口里用手机号验证码或微信扫码登录；登录成功后插件自动读取凭证，并关闭该窗口。',
              async callback(_code, ctx) {
                let r = { ok: false, error: '登录已取消' };
                try {
                  r = await waitForLoginInProfile(handle.dir, { signal: ctx && ctx.signal, timeoutMs: 5 * 60 * 1000 });
                } finally {
                  cleanupLoginBrowser(handle);
                }
                if (!r.ok) return { type: 'failed', error: r.error };
                return successOf(
                  { accountId: r.user.id, uid: r.user.id, exp: r.exp },
                  { source: 'clean-browser', email: r.user.email, nickname: r.user.nickname, userId: r.user.id },
                );
              },
            };
          },
        },
      ],

      async loader(getAuth) {
        let auth = {};
        try {
          auth = (await getAuth()) || {};
        } catch {}
        const accountId = String(auth.accountId || (auth.metadata && auth.metadata.userId) || 'default');
        // 插件内自动签到：北京日一天一次，后台跑，不阻塞请求
        resolveToken(auth)
          .then((t) => maybeAutoCheckin(t, checkinStatePath(directory)))
          .catch(() => {});
        return {
          baseURL: API_BASE,
          apiKey: 'local',
          async fetch(input, init) {
            return buildChatFetch(input, init, { auth, accountId });
          },
        };
      },

      // 额度卡片：宿主对 usage 有上下文超时，绝不阻塞。3 秒硬上限，超时降级。
      async usage(getAuth) {
        let auth = {};
        try {
          auth = (await getAuth()) || {};
        } catch {}
        const token = await resolveToken(auth);
        const withTimeout = (p, ms, tag) =>
          Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(tag + ' timeout')), ms))]);
        if (!token) {
          return {
            plan: '懂了鸭',
            windows: [{ name: '登录态', unit: '', balance: 0, display: '未检测到 token，请重新登录' }],
          };
        }
        try {
          const c = await withTimeout(fetchCredits(token), 3000, 'credits');
          const d = (c && c.data) || {};
          const balance = Number(d.balance || 0);
          const used = Number(d.totalUsed || 0);
          const gifted = Number(d.totalGifted || 0);
          const windows = [
            {
              name: used > 0 ? `积分余额（累计用 ${used}）` : '积分余额',
              unit: '积分',
              balance,
              display: `${balance} 积分`,
            },
          ];
          if (gifted) windows.push({ name: '赠送总额', unit: '积分', balance: gifted, display: `${gifted} 积分` });
          if (d.downloadQuota) {
            const dl = Number(d.downloadQuota.available || 0);
            windows.push({ name: '下载额度', unit: '次', balance: dl, display: `${dl} 次` });
          }
          if (d.watermarkQuota && Number(d.watermarkQuota.available || 0) > 0) {
            const wm = Number(d.watermarkQuota.available || 0);
            windows.push({ name: '水印额度', unit: '次', balance: wm, display: `${wm} 次` });
          }
          if (d.eggs && typeof d.eggs.balance === 'number') {
            const eg = Number(d.eggs.balance);
            windows.push({ name: '蛋', unit: '枚', balance: eg, display: `${eg} 枚` });
          }
          let me = null;
          try {
            me = await withTimeout(fetchMe(token), 2000, 'me');
          } catch {}
          return {
            plan: '懂了鸭',
            user: me && me.user ? me.user.nickname || me.user.displayId || undefined : undefined,
            windows,
            ...(magpie && magpie.cardActions
              ? { actions: [{ id: 'checkin', label: '立即签到' }, { id: 'topup', label: '打开资产页' }] }
              : {}),
          };
        } catch (e) {
          return {
            plan: '懂了鸭',
            windows: [
              {
                name: '积分余额',
                unit: '积分',
                balance: 0,
                display: '暂时取不到（' + ((e && e.message) || e) + '），推理不受影响',
              },
            ],
          };
        }
      },

      // 自动签到：magpie 每个北京日为每个已登录账号调用一次（用户开着签到时）。
      async checkin(getAuth) {
        let auth = {};
        try {
          auth = (await getAuth()) || {};
        } catch {}
        const token = await resolveToken(auth);
        if (!token) return { outcome: 'failed', message: '没有可用登录态' };
        try {
          const r = await doCheckin(token);
          const d = (r && r.data) || {};
          if (d.alreadyCheckedIn) return { outcome: 'done', message: '今天已经签过了', credit: 0 };
          return {
            outcome: 'claimed',
            credit: Number(d.credits || 0),
            message: d.credits ? `签到成功，+${d.credits} 积分` : '签到成功',
          };
        } catch (e) {
          const msg = (e && e.message) || String(e);
          if (/not found|404/i.test(msg)) return { outcome: 'inactive' };
          return { outcome: 'failed', message: msg };
        }
      },

      // 卡片操作：立即签到 / 打开资产页。
      async action(getAuth, provider, { id }) {
        if (id === 'topup') return { url: `${ORIGIN}/create` };
        if (id === 'checkin') {
          let auth = {};
          try {
            auth = (await getAuth()) || {};
          } catch {}
          const token = await resolveToken(auth);
          if (!token) return { message: '没有可用登录态' };
          const r = await doCheckin(token);
          const d = (r && r.data) || {};
          if (d.alreadyCheckedIn) return { message: '今天已经签过了' };
          return { message: d.credits ? `签到成功，+${d.credits} 积分` : '签到成功' };
        }
        return { message: '未知操作' };
      },
    },

    // 模型：以 /api/models 实时列表为主，config 的静态表兜底。
    provider: {
      id: PROVIDER,
      async models(provider) {
        try {
          const r = await fetchModels();
          const list = (r && r.models) || null;
          if (list && list.length) {
            const table = buildModels(list);
            const merged = { ...provider.models };
            for (const [id, m] of Object.entries(table)) {
              merged[id] = { ...(provider.models[id] || {}), ...m };
            }
            for (const id of Object.keys(merged)) if (!(id in table)) delete merged[id];
            return merged;
          }
        } catch (e) {
          log('fetchModels failed: ' + ((e && e.message) || e));
        }
        return provider.models;
      },
    },

    tools: {
      dongleya_probe: {
        description: '检查懂了鸭插件的登录态、额度与签到健康度',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          const out = { ok: true, provider: PROVIDER, origin: ORIGIN };
          const tok = await scanLocalTokens().catch(() => null);
          out.login = !!tok;
          if (tok) {
            out.tokenExpiresAt = tok.exp ? new Date(tok.exp * 1000).toISOString() : null;
            try {
              const me = await fetchMe(tok.token);
              out.user = { id: me.user.id, nickname: me.user.nickname };
            } catch (e) {
              out.me = String((e && e.message) || e);
            }
            try {
              const c = await fetchCredits(tok.token);
              out.credits = { balance: c.data && c.data.balance, totalUsed: c.data && c.data.totalUsed };
            } catch (e) {
              out.credits = String((e && e.message) || e);
            }
          }
          out.log = recentLog(10);
          return out;
        },
      },
    },

    dispose() {
      try {
        logoutHint();
      } catch {}
    },
  };
};

export default { id: PROVIDER, server: DongleyaPlugin };