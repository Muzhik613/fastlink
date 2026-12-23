// secretFill.js — fast_fill with secrets (args.secret / fields[label].secret, encrypted by the helper;
// docs/SECRET-FILL.md). The field is found with a placeholder; the value goes only into the one document that
// holds it, after that document's origin is checked against the origins the secret is bound to, and pinned by
// documentId so a navigation in between cannot receive it. page.js checks the field itself (fillSecret).
import { createSecretBox, noteFilled } from '../secretBox.js';

export const secretBox = createSecretBox();
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
export const hasSecret = (args) => isObj(args) && (args.secret != null || (isObj(args.fields) && Object.values(args.fields).some((f) => isObj(f) && f.secret != null)));
const refuse = (why) => ({ error: `fast_fill: secret not filled: ${why}`, code: 'secret_refused' });

// deps: { ctx: frames.js context whose run() takes a documentId, act: actWithFrames, box?, note?, getFrame? }
export async function fillSecrets(args, { ctx, act, box = secretBox, note = noteFilled, getFrame = (q) => chrome.webNavigation.getFrame(q) }) {
  const { __secrets: _drop, ...rest } = args;
  const opened = [];
  const take = async (spec) => {
    if (spec.value != null || spec.text != null || spec.append) throw new Error('a secret stands alone (no value, text or append)');
    opened.push(await box.open(spec.secret));
    return { ...spec, secret: opened.length - 1 };
  };
  let plan = rest;
  try {
    if (rest.append) throw new Error('a secret stands alone (no append)');
    if (rest.secret != null) plan = await take(rest);
    if (isObj(plan.fields)) {
      const fields = {};
      for (const [k, f] of Object.entries(plan.fields)) fields[k] = isObj(f) && f.secret != null ? await take(f) : f;
      plan = { ...plan, fields };
    }
  } catch (e) { return refuse(e.message); }

  const run = async (frameId, action, a) => {
    if (action !== 'fast_fill' || a.dryRun) return ctx.run(frameId, action, a);
    const ids = isObj(a.fields) ? Object.values(a.fields).filter((f) => isObj(f) && f.secret != null).map((f) => f.secret) : a.secret != null ? [a.secret] : [];
    if (!ids.length) return ctx.run(frameId, action, a);
    let doc = null, origin = null;
    try { doc = await getFrame({ tabId: ctx.tabId, frameId }); origin = new URL(doc.url).origin; } catch { /* refused below */ }
    if (!doc?.documentId || !origin || origin === 'null') return refuse('the page (or frame) holding the field has no readable address');
    for (const i of ids) if (!opened[i].origins.includes(origin)) return refuse(`it may be filled only on ${opened[i].origins.join(', ')}, and the field is on ${origin}`);
    const __secrets = {};
    for (const i of ids) { await note(opened[i]); __secrets[i] = { ...opened[i], origin }; }
    const r = await ctx.run(frameId, action, { ...a, __secrets }, doc.documentId);
    // a tab opened before this version runs a page script that does not know secrets: it saw no value
    const said = isObj(a.fields) ? Object.entries(a.fields).filter(([, f]) => isObj(f) && f.secret != null).map(([k]) => r?.fields?.[k]?.error) : [r?.error];
    if (said.some((e) => /no value provided/.test(e || ''))) return refuse('this tab still runs an older FastLink page script; reload the tab, then retry');
    return r;
  };
  return act({ ...ctx, run }, 'fast_fill', plan);
}
