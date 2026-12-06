const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const jwt = require('jsonwebtoken');

const app = express();
app.use(express.json());

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// 1. مسار إنشاء رابط الدفع
app.post('/api/zaincash/init', async (req, res) => {
  try {
    const { amount, userId, orderId } = req.body;

    // طلب التوكن من زين كاش
    const authRes = await fetch(`${process.env.ZAINCASH_BASE_URL}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: process.env.ZAINCASH_CLIENT_ID,
        client_secret: process.env.ZAINCASH_CLIENT_SECRET,
      }),
    });
    const { access_token } = await authRes.json();

    // إنشاء المعاملة
    const initRes = await fetch(`${process.env.ZAINCASH_BASE_URL}/api/v2/payment-gateway/transaction/init`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${access_token}`,
        'x-api-key': process.env.ZAINCASH_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount,
        currency: 'IQD',
        orderId,
        successUrl: process.env.SUCCESS_URL,
        failureUrl: process.env.FAILURE_URL,
      }),
    });

    const data = await initRes.json();

    // حفظ العملية في Supabase
    await supabase.from('transactions').insert({
      user_id: userId,
      zc_transaction_id: data.transactionId,
      amount,
      status: 'PENDING',
    });

    res.json({ redirectUrl: data.redirectUrl });
  } catch (error) {
    res.status(500).json({ error: 'فشل إنشاء الدفع' });
  }
});

// 2. مسار تأكيد الدفع التلقائي (Webhook)
app.post('/api/zaincash/webhook', async (req, res) => {
  try {
    const decoded = jwt.verify(req.body.token, process.env.ZAINCASH_CLIENT_SECRET);
    if (decoded.status === 'SUCCESS' || decoded.status === 'COMPLETED') {
      await supabase
        .from('transactions')
        .update({ status: 'SUCCESS' })
        .eq('zc_transaction_id', decoded.transactionId);
    }
    res.json({ received: true });
  } catch (err) {
    res.status(400).json({ error: 'Invalid Webhook' });
  }
});

module.exports = app;
