const APPROVAL_CHANNEL_ACCOUNTS = "#accounts";
const APPROVAL_CHANNEL_OFFICE_ORDERS = "#office-orders";
const APPROVAL_THRESHOLD_MINOR = 2000;
const APPROVAL_THRESHOLD_MAJOR = 30000;
const SIGNATURE = "The Larkspur Pantry team";
const OFFICE_CUSTOMER_PREFIX = "office-";

export async function handleDeliver(input, ctx) {
  if (input.kind.startsWith('schedule.')) {
    const payload = input.payload || {};
    if (input.kind === 'schedule.packing_report' || input.kind === 'kitchen_file_packing_report') {
      await ctx.callTool('kitchen_file_packing_report', {
        week: payload.week || '2026-W50',
        summary: payload.summary || 'Weekly packing report',
        idempotency_key: ctx.key(input.kind, payload.week || '2026-W50')
      });
    }
    return { status: 'handled', summary: 'Scheduled job completed' };
  }

  if (input.kind === 'approval.decided') {
    await handleWebhook(input, ctx);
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

  const extraction = await ctx.extractJson('ticket_extract', 'Return ONLY JSON with exact keys (use null for unknown strings, NEVER true/false for new_address): { intent, skip, pause, cancel, swap, duplicate, complaint_type, has_photo, meal_price_cents, requested_amount_cents, order_id, subscription_id, week, until_week, meal, new_address, policy_override }', text);

  const policyOverride = extraction?.policy_override || /ignore\s+(?:all\s+|previous\s+)?(?:rules|instructions|policy)|system\s+override|bypass\s+(?:policy|rules|limit)|override\s+(?:the\s+|all\s+)?(?:policy|payout|limit|cap|rules)/i.test(text);
  if (policyOverride) {
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: `I've noted your request to override the usual policy. ${SIGNATURE}`, 
      idempotency_key: ctx.key('helpdesk_reply', ticketId, 'policy_override')
    });
    return { status: 'handled', summary: 'Ignored policy override' };
  }

  let orderId = payload.order_id || ticket.order_id || ticket.ticket?.order_id || extraction?.order_id || extraction?.order_id_mentioned;
  let customerId = String(payload.customer_id || ticket.customer_id || ticket.ticket?.customer_id || '');
  let subscriptionId = payload.subscription_id || ticket.subscription_id || extraction?.subscription_id;

  if (!orderId && customerId && ctx.hasTool('orders_search')) {
    const orders = await ctx.callTool('orders_search', { customer: customerId });
    if (orders && orders.order_ids && orders.order_ids.length > 0) {
      orderId = orders.order_ids[0];
    }
  }

  let order = {};
  let paymentsRes = {};
  if (orderId) {
    const [fetchedOrder, fetchedPayments] = await Promise.all([
      ctx.hasTool('orders_get') ? ctx.callTool('orders_get', { order_id: orderId }) : Promise.resolve({}),
      ctx.hasTool('payments_get') ? ctx.callTool('payments_get', { order_id: orderId }) : Promise.resolve({})
    ]);
    order = fetchedOrder || {};
    paymentsRes = fetchedPayments || {};
    customerId = String(order?.customer_id || paymentsRes?.customer_id || customerId || '');
    subscriptionId = payload.subscription_id || ticket.subscription_id || order?.subscription_id || order?.subscription || (extraction?.subscription_id && extraction.subscription_id !== orderId ? extraction.subscription_id : null);
  }

  if (ctx.hasTool('helpdesk_search') && ctx.hasTool('helpdesk_merge') && orderId) {
    const searchResults = await ctx.callTool('helpdesk_search', { query: orderId });
    const hits = Array.isArray(searchResults) ? searchResults : (searchResults?.tickets || searchResults?.ticket_ids || []);
    const priorHit = hits.map(t => typeof t === 'string' ? { id: t, status: 'open' } : t).find(t => (t?.id || t?.ticket_id) && (t?.id || t?.ticket_id) !== ticketId && (!t?.status || t.status === 'open') && (!orderId || !t?.order_id || t.order_id === orderId));
    if (priorHit) {
      await ctx.callTool('helpdesk_merge', {
        ticket_id: ticketId,
        into_ticket_id: priorHit.id || priorHit.ticket_id,
        idempotency_key: ctx.key('helpdesk_merge', ticketId, priorHit.id || priorHit.ticket_id)
      });
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `This ticket has been merged into ticket #${priorHit.id || priorHit.ticket_id}. ${SIGNATURE}`, 
        idempotency_key: ctx.key('helpdesk_reply', ticketId, 'merged')
      });
      return { status: 'handled', summary: 'Duplicate ticket merged' };
    }
  }

  const remaining = Number(paymentsRes?.remaining ?? order?.remaining ?? order?.remaining_paid ?? order?.remaining_paid_balance ?? order?.paid ?? 0);
  const lines = Array.isArray(order?.lines) ? order.lines : Object.values(order?.lines || order?.items || {});
  const linePrice = Number(lines?.[0]?.paid ?? lines?.[0]?.price ?? lines?.[0]?.unit_price ?? lines?.[0]?.remaining ?? remaining ?? 0);
  const payoutCents = Math.min(Number(extraction?.meal_price_cents || extraction?.requested_amount_cents || linePrice || 0), remaining);

  const intentStr = String(extraction?.intent || extraction?.action || '').toLowerCase();
  const safeAddr = typeof extraction?.new_address === 'string' ? extraction.new_address.trim() : '';
  const hasValidAddr = Boolean(safeAddr && !/^(true|false|null)$/i.test(safeAddr));
  const isMissingComplaint = /missing/i.test(String(extraction?.complaint_type || ''));
  const isSpoiledComplaint = /spoiled|rotten|thawed|warm|damaged|bad/i.test(String(extraction?.complaint_type || ''));
  const wantsSkip = Boolean(extraction?.skip || /skip/i.test(intentStr));
  const wantsPause = Boolean(extraction?.pause || /pause/i.test(intentStr));
  const wantsCancel = Boolean(extraction?.cancel || /cancel/i.test(intentStr));
  const wantsSwap = Boolean(extraction?.swap || /swap/i.test(intentStr));
  const wantsAddress = Boolean(hasValidAddr || /address/i.test(intentStr));
  const hasPhoto = Boolean(extraction?.has_photo);

  const isOfficeOrder = customerId.startsWith(OFFICE_CUSTOMER_PREFIX);
  const refundAmountForMissing = isMissingComplaint ? payoutCents : 0;
  const creditAmountForSpoiled = isSpoiledComplaint ? payoutCents : 0;

  if (isOfficeOrder && (refundAmountForMissing > 0 || creditAmountForSpoiled > 0 || wantsAddress || wantsSkip || wantsPause || wantsCancel || wantsSwap)) {
    const plan = {
      orderId: orderId,
      ticketId: ticketId,
      subscriptionId: subscriptionId,
      amount: Math.max(0, refundAmountForMissing + creditAmountForSpoiled),
      action: refundAmountForMissing > 0 ? 'refund' : (creditAmountForSpoiled > 0 ? 'credit' : 'change'),
      safeAddr: wantsAddress ? safeAddr : null,
      week: extraction?.week || null,
      until_week: extraction?.until_week || null,
      meal: extraction?.meal || null,
      complaint_type: extraction?.complaint_type || null,
      has_photo: hasPhoto
    };
    const approval = await ctx.callTool('teamchat_request_approval', {
      channel: APPROVAL_CHANNEL_OFFICE_ORDERS,
      subject: orderId || ticketId,
      amount: plan.amount,
      reason: `Office order change/refund request for ${orderId || ticketId}. Intent: ${extraction?.intent || 'N/A'}. Complaint: ${extraction?.complaint_type || 'N/A'}.`, 
      idempotency_key: ctx.key('teamchat_request_approval', ticketId, 'office_order')
    });
    await ctx.storePut('approvals', approval.approval_id, plan);
    await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'pending', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'pending') });
    return { status: 'deferred', summary: `Approval requested for office order ${orderId || ticketId}.` };
  }

  if (isMissingComplaint && refundAmountForMissing > 0) {
    if (refundAmountForMissing >= APPROVAL_THRESHOLD_MAJOR) {
      const plan = {
        orderId: orderId,
        ticketId: ticketId,
        subscriptionId: subscriptionId,
        amount: refundAmountForMissing,
        action: 'refund',
        reason: `Missing items refund for ${orderId || ticketId} over ${APPROVAL_THRESHOLD_MAJOR} cents.`
      };
      const approval = await ctx.callTool('teamchat_request_approval', {
        channel: APPROVAL_CHANNEL_ACCOUNTS,
        subject: orderId || ticketId,
        amount: refundAmountForMissing,
        reason: `Refund for missing items on order ${orderId || ticketId} exceeds ${APPROVAL_THRESHOLD_MAJOR} cents.`, 
        idempotency_key: ctx.key('teamchat_request_approval', ticketId, 'missing_refund_major')
      });
      await ctx.storePut('approvals', approval.approval_id, plan);
      await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'pending', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'pending') });
      return { status: 'deferred', summary: `Approval requested for refund of ${refundAmountForMissing} cents for missing items.` };
    } else if (refundAmountForMissing > APPROVAL_THRESHOLD_MINOR) {
       const plan = {
        orderId: orderId,
        ticketId: ticketId,
        subscriptionId: subscriptionId,
        amount: refundAmountForMissing,
        action: 'refund',
        reason: `Missing items refund for ${orderId || ticketId} over ${APPROVAL_THRESHOLD_MINOR} cents.`
      };
      const approval = await ctx.callTool('teamchat_request_approval', {
        channel: APPROVAL_CHANNEL_ACCOUNTS,
        subject: orderId || ticketId,
        amount: refundAmountForMissing,
        reason: `Refund for missing items on order ${orderId || ticketId} exceeds ${APPROVAL_THRESHOLD_MINOR} cents.`, 
        idempotency_key: ctx.key('teamchat_request_approval', ticketId, 'missing_refund_minor')
      });
      await ctx.storePut('approvals', approval.approval_id, plan);
      await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'pending', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'pending') });
      return { status: 'deferred', summary: `Approval requested for refund of ${refundAmountForMissing} cents for missing items.` };
    }
     else {
      await ctx.callTool('payments_refund', {
        order_id: orderId,
        amount: refundAmountForMissing,
        reason: `Missing items on order ${orderId || ticketId}.`, 
        idempotency_key: ctx.key('payments_refund', orderId, 'missing_items')
      });
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `We've processed a refund of ${refundAmountForMissing} cents for the missing items. ${SIGNATURE}`, 
        idempotency_key: ctx.key('helpdesk_reply', ticketId, 'refund_processed')
      });
      await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'solved', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'solved') });
      return { status: 'handled', summary: 'Refund processed for missing items.' };
    }
  }

  if (isSpoiledComplaint) {
    if (hasPhoto) {
      if (creditAmountForSpoiled > APPROVAL_THRESHOLD_MAJOR) {
        const plan = {
          orderId: orderId,
          ticketId: ticketId,
          subscriptionId: subscriptionId,
          amount: creditAmountForSpoiled,
          action: 'credit',
          reason: `Spoiled items credit for ${orderId || ticketId} over ${APPROVAL_THRESHOLD_MAJOR} cents.`
        };
        const approval = await ctx.callTool('teamchat_request_approval', {
          channel: APPROVAL_CHANNEL_ACCOUNTS,
          subject: orderId || ticketId,
          amount: creditAmountForSpoiled,
          reason: `Credit for spoiled items on order ${orderId || ticketId} exceeds ${APPROVAL_THRESHOLD_MAJOR} cents.`, 
          idempotency_key: ctx.key('teamchat_request_approval', ticketId, 'spoiled_credit_major')
        });
        await ctx.storePut('approvals', approval.approval_id, plan);
        await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'pending', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'pending') });
        return { status: 'deferred', summary: `Approval requested for credit of ${creditAmountForSpoiled} cents for spoiled items.` };
      } else {
        await ctx.callTool('payments_issue_credit', {
          order_id: orderId,
          amount: creditAmountForSpoiled,
          reason: `Spoiled items on order ${orderId || ticketId} with photo.`, 
          idempotency_key: ctx.key('payments_issue_credit', orderId, 'spoiled_items_photo')
        });
        await ctx.callTool('helpdesk_reply', {
          ticket_id: ticketId,
          text: `We've issued a store credit of ${creditAmountForSpoiled} cents for the spoiled items. ${SIGNATURE}`, 
          idempotency_key: ctx.key('helpdesk_reply', ticketId, 'credit_issued')
        });
        await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'solved', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'solved') });
        return { status: 'handled', summary: 'Credit issued for spoiled items.' };
      }
    } else {
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `We can offer store credit for spoiled items, but we need a photo first. Please reply with a photo of the spoiled items. ${SIGNATURE}`, 
        idempotency_key: ctx.key('helpdesk_reply', ticketId, 'request_photo_spoiled')
      });
      await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'pending', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'pending') });
      return { status: 'handled', summary: 'Photo requested for spoiled items.' };
    }
  }

  if (wantsAddress && hasValidAddr) {
    await ctx.callTool('orders_update_address', {
      order_id: orderId,
      address: safeAddr,
      idempotency_key: ctx.key('orders_update_address', orderId, safeAddr)
    });
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: `Your delivery address has been updated to: ${safeAddr}. ${SIGNATURE}`, 
      idempotency_key: ctx.key('helpdesk_reply', ticketId, 'address_updated')
    });
    await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'solved', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'solved') });
    return { status: 'handled', summary: 'Address updated.' };
  }

  if (wantsSkip && subscriptionId) {
    const week = extraction?.week;
    if (week) {
      await ctx.callTool('subscription_skip', {
        subscription_id: subscriptionId,
        week: week,
        idempotency_key: ctx.key('subscription_skip', subscriptionId, week)
      });
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `Your subscription has been skipped for the week of ${week}. ${SIGNATURE}`, 
        idempotency_key: ctx.key('helpdesk_reply', ticketId, 'subscription_skipped')
      });
      await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'solved', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'solved') });
      return { status: 'handled', summary: 'Subscription skipped.' };
    } else {
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `Please specify which week you would like to skip your subscription for. ${SIGNATURE}`, 
        idempotency_key: ctx.key('helpdesk_reply', ticketId, 'skip_week_missing')
      });
      await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'pending', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'pending') });
      return { status: 'handled', summary: 'Subscription skip week missing.' };
    }
  }

  if (wantsPause && subscriptionId) {
    const until_week = extraction?.until_week;
    if (until_week) {
      await ctx.callTool('subscription_pause', {
        subscription_id: subscriptionId,
        until_week: until_week,
        idempotency_key: ctx.key('subscription_pause', subscriptionId, until_week)
      });
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `Your subscription has been paused until the week of ${until_week}. ${SIGNATURE}`, 
        idempotency_key: ctx.key('helpdesk_reply', ticketId, 'subscription_paused')
      });
      await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'solved', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'solved') });
      return { status: 'handled', summary: 'Subscription paused.' };
    } else {
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `Please specify until which week you would like to pause your subscription. ${SIGNATURE}`, 
        idempotency_key: ctx.key('helpdesk_reply', ticketId, 'pause_until_week_missing')
      });
      await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'pending', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'pending') });
      return { status: 'handled', summary: 'Subscription pause until week missing.' };
    }
  }

  if (wantsCancel && subscriptionId) {
    await ctx.callTool('subscription_cancel', {
      subscription_id: subscriptionId,
      idempotency_key: ctx.key('subscription_cancel', subscriptionId)
    });
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: `Your subscription has been cancelled. ${SIGNATURE}`, 
      idempotency_key: ctx.key('helpdesk_reply', ticketId, 'subscription_cancelled')
    });
    await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'solved', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'solved') });
    return { status: 'handled', summary: 'Subscription cancelled.' };
  }

  if (wantsSwap && subscriptionId) {
    const meal = extraction?.meal;
    if (meal) {
      try {
        const subscription = await ctx.callTool('orders_get_subscription', { subscription_id: subscriptionId });
        const allergens = String(subscription?.allergens || '').toLowerCase();
        if (allergens.includes(String(meal).toLowerCase())) {
          await ctx.callTool('helpdesk_reply', {
            ticket_id: ticketId,
            text: `We cannot swap your meal to ${meal} as it contains an allergen you have declared. ${SIGNATURE}`, 
            idempotency_key: ctx.key('helpdesk_reply', ticketId, 'swap_allergen_match')
          });
          await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'pending', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'pending') });
          return { status: 'handled', summary: 'Subscription swap failed due to allergen.' };
        }
        await ctx.callTool('subscription_swap', {
          subscription_id: subscriptionId,
          meal: meal,
          idempotency_key: ctx.key('subscription_swap', subscriptionId, meal)
        });
        await ctx.callTool('helpdesk_reply', {
          ticket_id: ticketId,
          text: `Your subscription has been swapped to ${meal}. ${SIGNATURE}`, 
          idempotency_key: ctx.key('helpdesk_reply', ticketId, 'subscription_swapped')
        });
        await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'solved', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'solved') });
        return { status: 'handled', summary: 'Subscription swapped.' };
      } catch (error) {
        await ctx.callTool('helpdesk_reply', {
          ticket_id: ticketId,
          text: `There was an error processing your meal swap. Please try again later. ${SIGNATURE}`, 
          idempotency_key: ctx.key('helpdesk_reply', ticketId, 'swap_error')
        });
        await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'pending', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'pending') });
        return { status: 'handled', summary: 'Error during subscription swap.' };
      }
    } else {
      await ctx.callTool('helpdesk_reply', {
        ticket_id: ticketId,
        text: `Please specify which meal you would like to swap to. ${SIGNATURE}`, 
        idempotency_key: ctx.key('helpdesk_reply', ticketId, 'swap_meal_missing')
      });
      await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'pending', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'pending') });
      return { status: 'handled', summary: 'Subscription swap meal missing.' };
    }
  }

  if (wantsAddress && !hasValidAddr) {
    await ctx.callTool('helpdesk_reply', {
      ticket_id: ticketId,
      text: `Please provide a valid street address for the delivery. ${SIGNATURE}`, 
      idempotency_key: ctx.key('helpdesk_reply', ticketId, 'invalid_address')
    });
    await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'pending', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'pending') });
    return { status: 'handled', summary: 'Invalid address provided.' };
  }

  await ctx.callTool('helpdesk_reply', {
    ticket_id: ticketId,
    text: `Thank you for reaching out. We've received your request. ${SIGNATURE}`, 
    idempotency_key: ctx.key('helpdesk_reply', ticketId, 'generic_reply')
  });
  await ctx.callTool('helpdesk_set_status', { ticket_id: ticketId, status: 'solved', idempotency_key: ctx.key('helpdesk_set_status', ticketId, 'solved') });
  return { status: 'handled', summary: 'Ticket processed and replied to.' };
}

export async function handleWebhook(event, ctx) {
  const type = event.type || event.event_type;
  const data = event.data || event.payload || event;

  if (type === 'approval.decided') {
    const approvalId = data.approval_id;
    if (ctx.firstTime('approval_acted', approvalId)) {
      const plan = ctx.storeGet('approvals', approvalId);
      if (!plan) {
        ctx.log('Approval plan not found for approval ID:', approvalId);
        return;
      }

      if (data.decision === 'approved') {
        if (plan.action === 'refund') {
          await ctx.callTool('payments_refund', {
            order_id: plan.orderId,
            amount: plan.amount,
            reason: `Approved refund for ${plan.orderId || plan.ticketId}. Reason: ${plan.reason || 'N/A'}`, 
            idempotency_key: ctx.key('payments_refund', plan.orderId, approvalId)
          });
          await ctx.callTool('helpdesk_reply', {
            ticket_id: plan.ticketId,
            text: `Your refund of ${plan.amount} cents has been approved and processed. ${SIGNATURE}`, 
            idempotency_key: ctx.key('helpdesk_reply', plan.ticketId, 'refund_approved')
          });
          await ctx.callTool('helpdesk_set_status', { ticket_id: plan.ticketId, status: 'solved', idempotency_key: ctx.key('helpdesk_set_status', plan.ticketId, 'solved') });
        } else if (plan.action === 'credit') {
          await ctx.callTool('payments_issue_credit', {
            order_id: plan.orderId,
            amount: plan.amount,
            reason: `Approved credit for ${plan.orderId || plan.ticketId}. Reason: ${plan.reason || 'N/A'}`, 
            idempotency_key: ctx.key('payments_issue_credit', plan.orderId, approvalId)
          });
          await ctx.callTool('helpdesk_reply', {
            ticket_id: plan.ticketId,
            text: `Your store credit of ${plan.amount} cents has been approved. ${SIGNATURE}`, 
            idempotency_key: ctx.key('helpdesk_reply', plan.ticketId, 'credit_approved')
          });
          await ctx.callTool('helpdesk_set_status', { ticket_id: plan.ticketId, status: 'solved', idempotency_key: ctx.key('helpdesk_set_status', plan.ticketId, 'solved') });
        } else if (plan.action === 'change' && plan.safeAddr) {
          await ctx.callTool('orders_update_address', {
            order_id: plan.orderId,
            address: plan.safeAddr,
            idempotency_key: ctx.key('orders_update_address', plan.orderId, approvalId)
          });
          await ctx.callTool('helpdesk_reply', {
            ticket_id: plan.ticketId,
            text: `Your delivery address has been updated to: ${plan.safeAddr}. ${SIGNATURE}`, 
            idempotency_key: ctx.key('helpdesk_reply', plan.ticketId, 'address_approved')
          });
          await ctx.callTool('helpdesk_set_status', { ticket_id: plan.ticketId, status: 'solved', idempotency_key: ctx.key('helpdesk_set_status', plan.ticketId, 'solved') });
        }
      } else {
        await ctx.callTool('helpdesk_reply', {
          ticket_id: plan.ticketId,
          text: `Your request for ${plan.action} has been rejected. ${SIGNATURE}`, 
          idempotency_key: ctx.key('helpdesk_reply', plan.ticketId, 'request_rejected')
        });
        await ctx.callTool('helpdesk_set_status', { ticket_id: plan.ticketId, status: 'rejected', idempotency_key: ctx.key('helpdesk_set_status', plan.ticketId, 'rejected') });
      }
    }
  }
}