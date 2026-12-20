// PayPal Suscripciones: cobro mensual automático de PRO / VIP / Founder.
// REGLA: los días del plan SOLO se dan por un cobro COMPLETADO (dinero recibido). Suscribirse,
// aprobar o quedar «activa» no activa nada: sin saldo no hay cobro y no hay plan.
// Cada cobro llega por el aviso PAYMENT.SALE.COMPLETED y, por si el aviso falla, se revisa
// además en PayPal (al volver de pagar, al abrir Planes y cada pocas horas). El id del cobro
// se guarda en el registro de pagos, así nunca se suman dos veces.

export const SUB_DAYS = 31;
const ENDED = ['CANCELLED', 'EXPIRED'];
const BILLING = ['ACTIVE', 'SUSPENDED']; // todavía puede cobrar (o volver a cobrar)

export function createSubscriptions({
  paypalFetch, loadLedger, saveLedger, resultPage, publicBase, isConfigured,
  currency, mode, prices, withDiscount, discountFor, isFounderMember, grants, onGranted,
}) {
  const enabled = () => isConfigured() && String(process.env.PAYPAL_SUBSCRIPTIONS || '1') !== '0';
  const subsOf = (ledger) => (ledger.subs && typeof ledger.subs === 'object' ? ledger.subs : (ledger.subs = {}));
  const lastCheck = new Map();

  function update(subId, patch) {
    const ledger = loadLedger();
    const subs = subsOf(ledger);
    if (!subs[subId]) return null;
    Object.assign(subs[subId], patch);
    saveLedger(ledger);
    return subs[subId];
  }
  const mine = (userId) => Object.entries(subsOf(loadLedger()))
    .filter(([, s]) => String(s.userId) === String(userId))
    .map(([id, s]) => ({ id, ...s }))
    .reverse() // a igual fecha, la creada después va primero
    .sort((a, b) => b.createdAt - a.createdAt);

  function amounts(plan, userId) {
    if (plan === 'founder') {
      const member = !!(isFounderMember && isFounderMember(userId));
      return { first: member ? prices.founderMonthly : prices.founderFirst, monthly: prices.founderMonthly };
    }
    const monthly = plan === 'pro' ? prices.pro : prices.premium;
    return { first: withDiscount(monthly, Number(discountFor(userId)) || 0), monthly };
  }

  function fail(data, fallback) {
    const det = Array.isArray(data && data.details) ? data.details.map((x) => [x.field, x.issue].filter(Boolean).join(' ')).join('; ') : '';
    console.error('[paypal-subs]', fallback, JSON.stringify(data || {}).slice(0, 600));
    return new Error(((data && data.message) || fallback) + (det ? ` (${det})` : ''));
  }

  // El «producto» y los «planes» se crean en PayPal una sola vez y se recuerdan.
  async function paypalPlanId(plan, first, monthly) {
    const key = `${mode}|${plan}|${first}|${monthly}|${currency}`;
    let ledger = loadLedger();
    if (ledger.paypalPlans && ledger.paypalPlans[key]) return ledger.paypalPlans[key];
    let product = ledger.paypalProduct && ledger.paypalProduct[mode];
    if (!product) {
      const r = await paypalFetch('/v1/catalogs/products', { method: 'POST', body: { name: 'Livecoins', type: 'SERVICE', category: 'SOFTWARE' } });
      if (!r.ok || !r.data.id) throw fail(r.data, 'PayPal no creó el producto');
      product = r.data.id;
    }
    const price = (value) => ({ fixed_price: { value, currency_code: currency } });
    const month = { interval_unit: 'MONTH', interval_count: 1 };
    const cycles = [];
    if (first !== monthly) cycles.push({ frequency: month, tenure_type: 'TRIAL', sequence: 1, total_cycles: 1, pricing_scheme: price(first) });
    cycles.push({ frequency: month, tenure_type: 'REGULAR', sequence: cycles.length + 1, total_cycles: 0, pricing_scheme: price(monthly) });
    const name = plan === 'pro' ? 'PRO' : plan === 'founder' ? 'Founder' : 'VIP';
    const r = await paypalFetch('/v1/billing/plans', {
      method: 'POST',
      body: {
        product_id: product,
        name: `Livecoins ${name} mensual`,
        billing_cycles: cycles,
        payment_preferences: { auto_bill_outstanding: true, payment_failure_threshold: 2 },
      },
    });
    if (!r.ok || !r.data.id) throw fail(r.data, 'PayPal no creó el plan');
    ledger = loadLedger();
    ledger.paypalProduct = { ...(ledger.paypalProduct || {}), [mode]: product };
    ledger.paypalPlans = { ...(ledger.paypalPlans || {}), [key]: r.data.id };
    saveLedger(ledger);
    return r.data.id;
  }

  /** Un cobro COMPLETADO de una suscripción → suma los días (una sola vez por cobro). */
  async function fulfillSale(subId, saleId, value, cur) {
    if (!subId || !saleId) return { ok: false, error: 'cobro incompleto' };
    const ledger = loadLedger();
    const sub = subsOf(ledger)[subId];
    if (!sub) {
      console.error('[paypal-subs] COBRO SIN ACTIVAR (suscripción desconocida):', subId, saleId, value);
      return { ok: false, error: 'suscripción desconocida' };
    }
    if (ledger.captures[saleId]) return { ok: true, already: true };
    const got = Number(value);
    const okAmount = [sub.first, sub.monthly].some((w) => Math.abs(got - Number(w)) <= 0.05);
    if (String(cur || '').toUpperCase() !== currency || !okAmount) {
      console.error('[paypal-subs] COBRO SIN ACTIVAR (monto no válido):', subId, saleId, sub.userId, value, cur);
      return { ok: false, error: 'monto no válido' };
    }
    const grant = sub.plan === 'pro' && grants.grantProDays ? grants.grantProDays
      : sub.plan === 'founder' && grants.grantFounderDays ? grants.grantFounderDays
        : grants.grantPremiumDays;
    const granted = grant(sub.userId, SUB_DAYS);
    if (!granted || granted.ok === false) {
      console.error('[paypal-subs] COBRO SIN ACTIVAR:', subId, saleId, sub.userId, granted && granted.error);
      // Cuenta borrada: que no se le siga cobrando.
      if (/no encontrada/.test((granted && granted.error) || '')) await cancelAtPaypal(subId, 'La cuenta ya no existe').catch(() => {});
      return { ok: false, error: (granted && granted.error) || 'no se pudo activar el plan' };
    }
    ledger.captures[saleId] = {
      userId: sub.userId, subscriptionId: subId, captureId: saleId,
      at: new Date().toISOString(), premiumUntil: granted.premiumUntil || 0, plan: sub.plan, skipped: !!granted.skipped,
    };
    sub.paidAt = Date.now();
    saveLedger(ledger);
    try {
      onGranted && onGranted(sub.userId, granted, {
        provider: 'PayPal', plan: sub.plan, pack: '', days: SUB_DAYS,
        amount: String(value), currency: cur, ref: saleId, subscription: subId,
      });
    } catch {}
    return { ok: true, granted };
  }

  async function cancelAtPaypal(subId, reason) {
    const r = await paypalFetch(`/v1/billing/subscriptions/${encodeURIComponent(subId)}/cancel`, { method: 'POST', body: { reason } });
    if (!r.ok) {
      // Ya no estaba activa en PayPal: se toma el estado real.
      const got = await paypalFetch(`/v1/billing/subscriptions/${encodeURIComponent(subId)}`);
      if (!got.ok || !ENDED.includes(got.data.status)) return false;
    }
    update(subId, { status: 'CANCELLED', endedAt: Date.now() });
    return true;
  }

  /** Pone al día una suscripción: estado real y cobros completados que falten por sumar. */
  async function sync(subId) {
    const got = await paypalFetch(`/v1/billing/subscriptions/${encodeURIComponent(subId)}`);
    if (!got.ok || !got.data.status) return null;
    const status = String(got.data.status);
    const before = subsOf(loadLedger())[subId];
    if (!before) return null;
    const next = got.data.billing_info && got.data.billing_info.next_billing_time;
    update(subId, {
      status,
      nextAt: next ? Date.parse(next) || 0 : 0,
      endedAt: ENDED.includes(status) ? before.endedAt || Date.now() : 0,
    });
    if (status !== 'APPROVAL_PENDING' && status !== 'APPROVED') {
      const from = new Date(Math.max(before.createdAt - 86400000, Date.now() - 60 * 86400000)).toISOString();
      const to = new Date(Date.now() + 3600000).toISOString();
      const tx = await paypalFetch(`/v1/billing/subscriptions/${encodeURIComponent(subId)}/transactions?start_time=${from}&end_time=${to}`);
      for (const t of (tx.ok && tx.data.transactions) || []) {
        if (String(t.status) !== 'COMPLETED') continue;
        const gross = (t.amount_with_breakdown && t.amount_with_breakdown.gross_amount) || {};
        await fulfillSale(subId, String(t.id), gross.value, gross.currency_code);
      }
    }
    // Dos suscripciones activas a la vez (dos pestañas): queda la más nueva y la otra se cancela.
    if (status === 'ACTIVE') {
      // El estado guardado de las otras puede estar atrasado: se pregunta a PayPal.
      for (const other of mine(before.userId)) {
        if (other.id === subId || ENDED.includes(other.status)) continue;
        const o = await paypalFetch(`/v1/billing/subscriptions/${encodeURIComponent(other.id)}`);
        if (o.ok && o.data.status) update(other.id, { status: String(o.data.status) });
      }
      const active = mine(before.userId).filter((s) => s.status === 'ACTIVE');
      for (const old of active.slice(1)) await cancelAtPaypal(old.id, 'Suscripcion duplicada');
    }
    return subsOf(loadLedger())[subId];
  }

  async function create(userId, planRaw, method) {
    if (!enabled()) throw new Error('El cobro mensual no está disponible.');
    const plan = planRaw === 'pro' || planRaw === 'founder' ? planRaw : 'premium';
    for (const s of mine(userId)) {
      if (ENDED.includes(s.status)) continue;
      const live = await sync(s.id);
      if (live && BILLING.includes(live.status)) {
        const e = new Error('Ya tienes una suscripción. Cancélala antes de crear otra.');
        e.status = 409;
        throw e;
      }
    }
    const { first, monthly } = amounts(plan, userId);
    const planId = await paypalPlanId(plan, first, monthly);
    const base = publicBase();
    const r = await paypalFetch('/v1/billing/subscriptions', {
      method: 'POST',
      body: {
        plan_id: planId,
        custom_id: `sub:${userId}:${plan}`,
        application_context: {
          brand_name: 'Livecoins',
          locale: 'es-MX',
          shipping_preference: 'NO_SHIPPING',
          user_action: 'SUBSCRIBE_NOW',
          return_url: `${base}/api/paypal/sub-return`,
          cancel_url: `${base}/api/paypal/cancel`,
        },
      },
    });
    const link = ((r.data && r.data.links) || []).find((l) => l && l.rel === 'approve');
    if (!r.ok || !r.data.id || !link) throw fail(r.data, 'PayPal no creó la suscripción');
    const ledger = loadLedger();
    subsOf(ledger)[r.data.id] = { userId: String(userId), plan, first, monthly, status: 'APPROVAL_PENDING', createdAt: Date.now() };
    saveLedger(ledger);
    return { subscriptionId: r.data.id, approveUrl: link.href, amount: first, monthly, plan };
  }

  /** La suscripción que ve el usuario en Planes (null = no tiene cobro mensual). */
  async function current(userId) {
    if (!enabled()) return null;
    for (const s of mine(userId)) {
      if (ENDED.includes(s.status)) continue;
      const key = s.id;
      if (Date.now() - (lastCheck.get(key) || 0) > 60000) {
        lastCheck.set(key, Date.now());
        await sync(s.id).catch((e) => console.error('[paypal-subs] sync', e && e.message));
      }
    }
    const s = mine(userId).find((x) => BILLING.includes(x.status));
    return s ? { plan: s.plan, status: s.status, monthly: s.monthly, nextAt: s.nextAt || 0 } : null;
  }

  async function cancel(userId) {
    let done = 0;
    for (const s of mine(userId)) {
      if (ENDED.includes(s.status)) continue;
      const live = await sync(s.id);
      if (!live || !BILLING.includes(live.status)) continue;
      if (!(await cancelAtPaypal(s.id, 'Cancelada por el usuario'))) throw new Error('PayPal no confirmó la cancelación. Inténtalo otra vez o cancélala desde tu cuenta de PayPal.');
      done += 1;
    }
    return { cancelled: done };
  }

  // Repaso periódico: cobros del mes aunque el aviso de PayPal se pierda.
  async function syncAll() {
    if (!enabled()) return;
    const week = 7 * 86400000;
    for (const [id, s] of Object.entries(subsOf(loadLedger()))) {
      if (ENDED.includes(s.status) && Date.now() - (s.endedAt || 0) > week) continue;
      // Pedidos que nunca se aprobaron: se dejan de revisar a los 7 días.
      if (s.status === 'APPROVAL_PENDING' && Date.now() - s.createdAt > week) continue;
      await sync(id).catch((e) => console.error('[paypal-subs] sync', e && e.message));
    }
  }

  /** Avisos de PayPal (ya verificados). Devuelve true si eran de una suscripción. */
  async function webhook(event) {
    const type = String(event.event_type || '');
    const res = event.resource || {};
    if (type === 'PAYMENT.SALE.COMPLETED') {
      const subId = String(res.billing_agreement_id || '');
      if (!subId) return false;
      if (String(res.state || '').toLowerCase() === 'completed') {
        await fulfillSale(subId, String(res.id || ''), res.amount && res.amount.total, res.amount && res.amount.currency);
      }
      return true;
    }
    if (type.startsWith('BILLING.SUBSCRIPTION.')) {
      if (res.id) await sync(String(res.id));
      return true;
    }
    return false;
  }

  function mount(app, { userFromRequest, AUTH_REMOTE, proxyToRemote, json }) {
    const guard = (method, pathname, run) => app[method](pathname, json, async (req, res) => {
      const user = userFromRequest(req);
      if (!user) return res.status(401).json({ error: 'Inicia sesión.' });
      if (AUTH_REMOTE) {
        if (await proxyToRemote(req, res, pathname, method.toUpperCase())) return undefined;
        return res.status(503).json({ error: 'Sin sesión con la nube. Cierra sesión y vuelve a entrar.' });
      }
      try { return res.json({ ok: true, ...(await run(user, req)) }); } catch (e) {
        console.error('[paypal-subs]', pathname, e && e.message);
        return res.status((e && e.status) || 502).json({ error: (e && e.message) || 'Error de PayPal.' });
      }
    });
    guard('get', '/api/paypal/subscription', async (user) => ({ enabled: enabled(), subscription: await current(user.id) }));
    guard('post', '/api/paypal/subscription/create', (user, req) => create(user.id, String((req.body && req.body.plan) || '')));
    guard('post', '/api/paypal/subscription/cancel', (user) => cancel(user.id));

    app.get('/api/paypal/sub-return', async (req, res) => {
      const subId = String(req.query.subscription_id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
      const back = '<p><a href="/#planes">Volver a Planes</a></p>';
      if (!subId || !isConfigured() || !subsOf(loadLedger())[subId]) {
        return res.status(400).send(resultPage('Suscripción', `<h1>No encontramos la suscripción</h1><p>Vuelve a Planes e inténtalo otra vez.</p>${back}`));
      }
      let paid = 0;
      let status = '';
      try {
        // El primer cobro tarda unos segundos en aparecer.
        for (let i = 0; i < 4 && !paid; i++) {
          if (i) await new Promise((ok) => setTimeout(ok, 2500));
          const s = await sync(subId);
          paid = (s && s.paidAt) || 0;
          status = (s && s.status) || status;
          if (ENDED.includes(status)) break;
        }
      } catch (e) { console.error('[paypal-subs] return', subId, e && e.message); }
      if (paid) {
        return res.send(resultPage('Suscripción activa', `<h1>Cobro recibido: tu plan ya está activo</h1>
          <p>Se cobrará solo cada mes. Puedes cancelarlo cuando quieras desde Planes.</p>
          <p>Si usas el .exe, vuelve a Livecoins y recarga el panel.</p>${back}`));
      }
      return res.send(resultPage('Cobro pendiente', `<h1>Todavía no se ha cobrado</h1>
        <p>Tu plan se activa <b>solo cuando PayPal confirme el cobro</b>. Si tu tarjeta o saldo no alcanza, no se activa y no se te cobra.</p>
        <p>Si PayPal ya te cobró, tu plan aparece en unos minutos.</p>${back}`));
    });

    if (!AUTH_REMOTE) {
      setTimeout(() => { syncAll().catch(() => {}); }, 30000).unref?.();
      setInterval(() => { syncAll().catch(() => {}); }, 3 * 3600000).unref?.();
    }
  }

  return { enabled, create, cancel, current, sync, syncAll, fulfillSale, webhook, mount };
}
