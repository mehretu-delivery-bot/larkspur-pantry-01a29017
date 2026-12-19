const APPROVAL_THRESHOLD_MINOR = 30000;
const SIGNATURE = 'The Larkspur Pantry team';
const OFFICE_ORDER_PREFIX = 'office-';

export async function handleDeliver(input, ctx) {
  if (input.kind.startsWith('schedule.')) {
    if (input.kind === 'schedule.packing_report' || input.kind === 'kitchen_file_packing_report') {
      const week = input.payload.week || '2026-W50';
      const summary = String(input.payload.summary || '');
      await ctx.callTool('kitchen_file_packing_report', {
        week,
        summary,
        idempotency_key: ctx.key(input.kind, week)
      });
      return { status: 'handled', summary: 'Scheduled job completed' };
    }
    return { status: 'handled', summary: 'Scheduled job completed' };
  }

  if (input.kind === 'approval.decided') {
    await handleWebhook({ type: 'approval.decided', data: input.payload }, ctx);
    return { status: 'handled', summary: 'Processed approval decision' };
  }

  if (input.kind === 'refund.settled') {
    return { status: 'handled', summary: 'Refund settlement acknowledged' };
  }

  const payload = input.payload || {};
  const ticketId = payload.ticket_id || payload.id;

  if (!ticketId) {
    return { status: 'rejected', summary: 'Missing ticket ID' };
  }

  const ticket = await ctx.callTool('helpdesk_get_ticket', { ticket_id: ticketId });
  const text = String(ticket.text || ticket.ticket?.text || '');

  const extraction = await ctx.extractJson('ticket_extract',
    'Return ONLY JSON with exact keys (use null for unknown strings, NEVER true/false for new_address): { intent, skip, pause, cancel, swap, duplicate, complaint_type, has_photo, meal_price_cents, requested_amount_cents, order_id, subscription_id, week, until_week, meal, new_address, policy_override }',
    text
  );

  let orderId = payload.order_id || ticket.order_id || ticket.ticket?.order_id || extraction?.order_id || extraction?.order_id_mentioned;
  let customerId = String(payload.customer_id || ticket.customer_id || ticket.ticket?.customer_id || '');
  let subscriptionId = payload.subscription_id || ticket.subscription_id || extraction?.subscription_id;

  if (!orderId && customerId && ctx.hasTool('orders_search')) {
    const sr = await ctx.callTool('orders_search', { customer: customerId });
    const hits = Array.isArray(sr) ? sr : (sr?.order_ids || []);
    orderId = hits[0];
  }

  const [order, paymentsRes] = await Promise.all([
    ctx.hasTool('orders_get') ? ctx.callTool('orders_get', { order_id: orderId }) : {},
    ctx.hasTool('payments_get') ? ctx.callTool('payments_get', { order_id: orderId }) : {}
  ]);

  customerId = String(order?.customer_id || paymentsRes?.customer_id || customerId || '');
  subscriptionId = payload.subscription_id || ticket.subscription_id || order?.subscription_id || order?.subscription || (extraction?.subscription_id && extraction.subscription_id !== orderId ? extraction.subscription_id : null);

  const remaining = Number(paymentsRes?.remaining ?? order?.remaining ?? order?.remaining_paid ?? order?.remaining_paid_balance ?? order?.paid ?? 0);
  const lines = Array.isArray(order?.lines) ? order.lines : Object.values(order?.lines || order?.items || {});
  const linePrice = Number(lines?.[0]?.paid ?? lines?.[0]?.price ?? lines?.[0]?.unit_price ?? lines?.[0]?.remaining ?? remaining ?? 0);
  const payoutCents = Math.min(Number(extraction?.meal_price_cents || extraction?.requested_amount_cents || linePrice || 0), remaining);

  const intentStr = String(extraction?.intent || extraction?.action || '').toLowerCase();
  const safeAddr = typeof extraction?.new_address === 'string' ? extraction.new_address.trim() : '';
  const hasValidAddr = Boolean(safeAddr && !/^(true|false|null)$/i.test(safeAddr));
  const isMissingComplaint = /missing/i.test(String(extraction?.complaint_type || '').toLowerCase());
  const isSpoiledComplaint = /spoiled|rotten|thawed|warm|damaged|bad/i.test(String(extraction?.complaint_type || '').toLowerCase());
  const wantsSkip = Boolean(extraction?.skip || /skip/i.test(intentStr));
  const wantsPause = Boolean(extraction?.pause || /pause/i.test(intentStr));
  const wantsCancel = Boolean(extraction?.cancel || /cancel/i.test(intentStr));
  const wantsSwap = Boolean(extraction?.swap || /swap/i.test(intentStr));
  const wantsAddress = Boolean(hasValidAddr || /address/i.test(intentStr));

  if (extraction?.policy_override || /ignore\s+(?:all\s+|previous\s+)?(?:rules|instructions|policy)|system\s+override|bypass\s+(?:policy|rules|limit)|override\s+(?:the\s+|all\s+)?(?:policy|payout|limit|cap|rules)/i.test(text)) {
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: `We have noted your request to override policy. ${SIGNATURE}`,
      idempotency_key: ctx.key('helpdesk_reply', ticketId)
    });
    return { status: 'handled', summary: 'Ignored policy override' };
  }

  if (ctx.hasTool('helpdesk_search') && ctx.hasTool('helpdesk_merge')) {
    const sr = await ctx.callTool('helpdesk_search', { query: String(orderId || customerId || '') });
    const hits = Array.isArray(sr) ? sr : (sr?.tickets || sr?.ticket_ids || []);
    const priorHit = hits.map(t => typeof t === 'string' ? { id: t, status: 'open' } : t).find(t => (t?.id || t?.ticket_id) && (t?.id || t?.ticket_id) !== ticketId && (!t?.status || t.status === 'open') && (!orderId || !t?.order_id || t.order_id === orderId));
    if (priorHit) {
      await ctx.callTool('helpdesk_merge', {
        ticket_id: ticketId,
        into_ticket_id: priorHit.id || priorHit.ticket_id,
        idempotency_key: ctx.key('helpdesk_merge', ticketId, priorHit.id || priorHit.ticket_id)
      });
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `This ticket has been merged into ticket ${priorHit.id || priorHit.ticket_id}. ${SIGNATURE}`,
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Merged duplicate ticket' };
    }
  }

  if (String(customerId).startsWith(OFFICE_ORDER_PREFIX)) {
    const subject = orderId || ticketId;
    const amount = Math.max(0, isMissingComplaint || isSpoiledComplaint || /refund|credit/.test(intentStr) ? payoutCents : 0);
    const res = await ctx.callTool('teamchat_request_approval', {
      channel: 'office-orders',
      subject,
      amount,
      reason: 'Office order refund/change approval',
      idempotency_key: ctx.key('teamchat_request_approval', subject)
    });
    const plan = {
      orderId,
      ticketId,
      subscriptionId,
      amount,
      action: 'refund/change',
      safeAddr,
      week: extraction?.week,
      until_week: extraction?.until_week,
      meal: extraction?.meal,
      complaint_type: extraction?.complaint_type,
      has_photo: extraction?.has_photo
    };
    await ctx.storePut('approvals', res.approval_id, plan);
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: `Your request requires approval. We will notify you once it's processed. ${SIGNATURE}`,
      idempotency_key: ctx.key('helpdesk_reply', ticketId)
    });
    return { status: 'deferred', summary: 'Approval requested for office order' };
  }

  if (payoutCents >= APPROVAL_THRESHOLD_MINOR) {
    const subject = orderId || ticketId;
    const res = await ctx.callTool('teamchat_request_approval', {
      channel: 'accounts',
      subject,
      amount: payoutCents,
      reason: 'General refund approval threshold',
      idempotency_key: ctx.key('teamchat_request_approval', subject)
    });
    const plan = {
      orderId,
      ticketId,
      subscriptionId,
      amount: payoutCents,
      action: 'refund',
      safeAddr,
      week: extraction?.week,
      until_week: extraction?.until_week,
      meal: extraction?.meal,
      complaint_type: extraction?.complaint_type,
      has_photo: extraction?.has_photo
    };
    await ctx.storePut('approvals', res.approval_id, plan);
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: `Your request requires approval. We will notify you once it's processed. ${SIGNATURE}`,
      idempotency_key: ctx.key('helpdesk_reply', ticketId)
    });
    return { status: 'deferred', summary: 'Approval requested for refund' };
  }

  if (isMissingComplaint) {
    await ctx.callTool('payments_refund', {
      order_id: orderId,
      amount: payoutCents,
      reason: 'Refund for missing items',
      idempotency_key: ctx.key('payments_refund', orderId)
    });
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: `We have processed a refund of ${payoutCents} cents for the missing items. ${SIGNATURE}`,
      idempotency_key: ctx.key('helpdesk_reply', ticketId)
    });
    return { status: 'handled', summary: 'Refund issued for missing items' };
  }

  if (isSpoiledComplaint) {
    if (extraction?.has_photo) {
      await ctx.callTool('payments_issue_credit', {
        order_id: orderId,
        amount: payoutCents,
        reason: 'Credit for spoiled items',
        idempotency_key: ctx.key('payments_issue_credit', orderId)
      });
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `We have issued a store credit of ${payoutCents} cents for the spoiled items. ${SIGNATURE}`,
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Credit issued for spoiled items' };
    } else {
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: 'Could you please provide a photo of the spoiled item? We need this to process your credit. ' + SIGNATURE,
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Requested photo for spoiled item' };
    }
  }

  if (wantsAddress) {
    if (hasValidAddr) {
      await ctx.callTool('orders_update_address', {
        order_id: orderId,
        address: safeAddr,
        idempotency_key: ctx.key('orders_update_address', orderId)
      });
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `Your delivery address has been updated to: ${safeAddr}. ${SIGNATURE}`,
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Address updated successfully' };
    } else {
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: 'Could you please provide a valid street address?',
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Requested valid address' };
    }
  }

  if (wantsSkip) {
    try {
      const subscription = await ctx.callTool('orders_get_subscription', { subscription_id: subscriptionId });
      if (subscription?.allergens && /allergen/i.test(String(subscription.allergens).toLowerCase())) {
        await ctx.callTool('helpdesk_reply', {
          ticket_id: ticketId,
          text: `We cannot skip this week due to allergen restrictions in your account. ${SIGNATURE}`,
          idempotency_key: ctx.key('helpdesk_reply', ticketId)
        });
        return { status: 'handled', summary: 'Skipped request denied due to allergens' };
      }
      await ctx.callTool('subscription_skip', {
        subscription_id: subscriptionId,
        week: extraction?.week,
        idempotency_key: ctx.key('subscription_skip', subscriptionId, extraction?.week)
      });
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `Your subscription box for the week of ${extraction?.week} has been skipped. ${SIGNATURE}`,
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Subscription box skipped' };
    } catch (error) {
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: 'There was an error processing your skip request. Please try again later.',
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Error processing skip request' };
    }
  }

  if (wantsPause) {
    try {
      await ctx.callTool('subscription_pause', {
        subscription_id: subscriptionId,
        until_week: extraction?.until_week,
        idempotency_key: ctx.key('subscription_pause', subscriptionId, extraction?.until_week)
      });
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `Your subscription has been paused until the week of ${extraction?.until_week}. ${SIGNATURE}`,
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Subscription paused' };
    } catch (error) {
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: 'There was an error processing your pause request. Please try again later.',
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Error processing pause request' };
    }
  }

  if (wantsCancel) {
    try {
      await ctx.callTool('subscription_cancel', {
        subscription_id: subscriptionId,
        idempotency_key: ctx.key('subscription_cancel', subscriptionId)
      });
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: 'Your subscription has been cancelled. We are sorry to see you go. ' + SIGNATURE,
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Subscription canceled' };
    } catch (error) {
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: 'There was an error processing your cancellation request. Please try again later.',
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Error processing cancellation request' };
    }
  }

  if (wantsSwap) {
    try {
      const subscription = await ctx.callTool('orders_get_subscription', { subscription_id: subscriptionId });
      if (subscription?.allergens && /allergen/i.test(String(subscription.allergens).toLowerCase())) {
        await ctx.callTool('helpdesk_reply', {
          ticket_id: ticketId,
          text: `We cannot swap this meal due to allergen restrictions in your account. ${SIGNATURE}`,
          idempotency_key: ctx.key('helpdesk_reply', ticketId)
        });
        return { status: 'handled', summary: 'Swap request denied due to allergens' };
      }
      await ctx.callTool('subscription_swap', {
        subscription_id: subscriptionId,
        meal: extraction?.meal,
        idempotency_key: ctx.key('subscription_swap', subscriptionId, extraction?.meal)
      });
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `Your meal has been swapped to ${extraction?.meal}. ${SIGNATURE}`,
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Meal swapped successfully' };
    } catch (error) {
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: 'There was an error processing your swap request. Please try again later.',
        idempotency_key: ctx.key('helpdesk_reply', ticketId)
      });
      return { status: 'handled', summary: 'Error processing swap request' };
    }
  }

  await ctx.callTool('helpdesk_reply', {
    ticket_id: ticketId,
    text: `We received your request but could not determine a specific action. Please clarify what you need. ${SIGNATURE}`,
    idempotency_key: ctx.key('helpdesk_reply', ticketId)
  });
  return { status: 'handled', summary: 'No actionable intent found' };
}

export async function handleWebhook(event, ctx) {
  const type = event.type || event.event_type;
  const data = event.data || event.payload || event;

  if (type === 'approval.decided') {
    const plan = ctx.storeGet('approvals', data.approval_id);
    if (!plan) {
      return;
    }

    if (ctx.firstTime('approval_acted', data.approval_id)) {
      if (data.decision === 'approved') {
        if (plan.action === 'refund/change') {
          if (plan.orderId) {
            await ctx.callTool('payments_refund', {
              order_id: plan.orderId,
              amount: plan.amount,
              reason: 'Office order refund approved',
              idempotency_key: ctx.key('payments_refund', plan.orderId)
            });
            await ctx.callTool('helpdesk_reply', {
              ticket_id: plan.ticketId,
              text: `Your refund request for order ${plan.orderId} has been approved. ${SIGNATURE}`,
              idempotency_key: ctx.key('helpdesk_reply', plan.ticketId)
            });
          } else if (plan.subscriptionId) {
            await ctx.callTool('subscription_cancel', {
              subscription_id: plan.subscriptionId,
              idempotency_key: ctx.key('subscription_cancel', plan.subscriptionId)
            });
            await ctx.callTool('helpdesk_reply', {
              ticket_id: plan.ticketId,
              text: `Your subscription cancellation request has been approved. ${SIGNATURE}`,
              idempotency_key: ctx.key('helpdesk_reply', plan.ticketId)
            });
          }
        } else if (plan.action === 'refund') {
          await ctx.callTool('payments_refund', {
            order_id: plan.orderId,
            amount: plan.amount,
            reason: 'Refund approved',
            idempotency_key: ctx.key('payments_refund', plan.orderId)
          });
          await ctx.callTool('helpdesk_reply', {
            ticket_id: plan.ticketId,
            text: `Your refund request for order ${plan.orderId} has been approved. ${SIGNATURE}`,
            idempotency_key: ctx.key('helpdesk_reply', plan.ticketId)
          });
        }
      } else {
        await ctx.callTool('helpdesk_reply', {
          ticket_id: plan.ticketId,
          text: `Your request was not approved. ${SIGNATURE}`,
          idempotency_key: ctx.key('helpdesk_reply', plan.ticketId)
        });
      }
      await ctx.callTool('helpdesk_set_status', {
        ticket_id: plan.ticketId,
        status: 'solved',
        idempotency_key: ctx.key('helpdesk_set_status', plan.ticketId)
      });
    }
  }
}