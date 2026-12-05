const express = require('express');
const router = express.Router();
const db = require('../database');
const { authMiddleware } = require('../middleware/auth');

router.use(authMiddleware);

// GET /api/payables
router.get('/', (req, res) => {
  try {
    const payables = db.prepare('SELECT * FROM payables WHERE user_id = ? ORDER BY due_date ASC').all(req.user.id);
    const payments = db.prepare('SELECT id, payable_id, amount, paid_at FROM payable_payments WHERE user_id = ? ORDER BY paid_at ASC, id ASC').all(req.user.id);
    const paymentsByPayable = new Map();
    payments.forEach(payment => {
      if (!paymentsByPayable.has(payment.payable_id)) paymentsByPayable.set(payment.payable_id, []);
      paymentsByPayable.get(payment.payable_id).push(payment);
    });
    res.json(payables.map(item => {
      const itemPayments = paymentsByPayable.get(item.id) || [];
      return { ...item, payments: itemPayments, partial_paid: itemPayments.reduce((sum, payment) => sum + Number(payment.amount || 0), 0) };
    }));
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// POST /api/payables
router.post('/', (req, res) => {
  try {
    const { person_name, amount, description, due_date, is_paid, is_installment, total_installments, paid_installments, installment_amount } = req.body;

    if (!person_name || amount === undefined) {
      return res.status(400).json({ error: 'Kişi adı ve tutar gerekli' });
    }

    const instAmount = is_installment ? (installment_amount || (amount / (total_installments || 1))) : 0;

    const result = db.prepare(`
      INSERT INTO payables (user_id, person_name, amount, description, due_date, is_paid, is_installment, total_installments, paid_installments, installment_amount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      req.user.id, person_name, amount, description || null, due_date || null,
      is_paid || 0,
      is_installment ? 1 : 0,
      total_installments || 1,
      paid_installments || 0,
      instAmount
    );

    if (is_paid) {
      db.prepare('UPDATE payables SET paid_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?').run(result.lastInsertRowid, req.user.id);
    }

    const payable = db.prepare('SELECT * FROM payables WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json(payable);
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// PUT /api/payables/:id
router.put('/:id', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM payables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) {
      return res.status(404).json({ error: 'Verecek bulunamadı' });
    }

    const { person_name, amount, description, due_date, is_paid, is_installment, total_installments, paid_installments, installment_amount } = req.body;

    db.prepare(`
      UPDATE payables SET person_name = ?, amount = ?, description = ?, due_date = ?, is_paid = ?,
      is_installment = ?, total_installments = ?, paid_installments = ?, installment_amount = ?
      WHERE id = ? AND user_id = ?
    `).run(
      person_name || item.person_name,
      amount !== undefined ? amount : item.amount,
      description !== undefined ? description : item.description,
      due_date || item.due_date,
      is_paid !== undefined ? is_paid : item.is_paid,
      is_installment !== undefined ? (is_installment ? 1 : 0) : item.is_installment,
      total_installments !== undefined ? total_installments : item.total_installments,
      paid_installments !== undefined ? paid_installments : item.paid_installments,
      installment_amount !== undefined ? installment_amount : item.installment_amount,
      id, req.user.id
    );

    if (is_paid !== undefined) {
      db.prepare(`UPDATE payables SET paid_at = CASE WHEN ? THEN COALESCE(paid_at, CURRENT_TIMESTAMP) ELSE NULL END WHERE id = ? AND user_id = ?`)
        .run(is_paid ? 1 : 0, id, req.user.id);
    }

    const updated = db.prepare('SELECT * FROM payables WHERE id = ?').get(id);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// DELETE /api/payables/:id
router.delete('/:id', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM payables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) {
      return res.status(404).json({ error: 'Verecek bulunamadı' });
    }

    db.prepare('DELETE FROM payables WHERE id = ? AND user_id = ?').run(id, req.user.id);
    res.json({ message: 'Verecek silindi' });
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// POST /api/payables/:id/payments — record an arbitrary partial payment
router.post('/:id/payments', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM payables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) return res.status(404).json({ error: 'Verecek bulunamadı' });
    if (item.is_installment) return res.status(400).json({ error: 'Bu kayıt taksitli; taksit ödeme düğmesini kullanın' });
    if (item.is_paid) return res.status(400).json({ error: 'Bu borç zaten tamamen ödenmiş' });

    const amount = Math.round((Number(req.body.amount) + Number.EPSILON) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Ödeme tutarı sıfırdan büyük olmalı' });
    const paidAt = String(req.body.paid_at || new Date().toISOString().slice(0, 10));
    const parsedPaidAt = new Date(`${paidAt}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(paidAt) || Number.isNaN(parsedPaidAt.getTime()) || parsedPaidAt.toISOString().slice(0, 10) !== paidAt) {
      return res.status(400).json({ error: 'Geçerli bir ödeme tarihi girin' });
    }

    const paidSoFar = db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM payable_payments WHERE payable_id = ? AND user_id = ?').get(id, req.user.id).total;
    const remaining = Math.round(((Number(item.amount) || 0) - Number(paidSoFar || 0)) * 100) / 100;
    if (amount > remaining) return res.status(400).json({ error: `Ödeme kalan borçtan fazla olamaz (${remaining.toFixed(2)})` });

    const newPaidTotal = Math.round((Number(paidSoFar || 0) + amount) * 100) / 100;
    const isComplete = newPaidTotal >= Number(item.amount) - 0.005;
    const savePayment = db.transaction(() => {
      db.prepare('INSERT INTO payable_payments (user_id, payable_id, amount, paid_at) VALUES (?, ?, ?, ?)')
        .run(req.user.id, id, amount, paidAt);
      db.prepare('UPDATE payables SET is_paid = ?, paid_at = ? WHERE id = ? AND user_id = ?')
        .run(isComplete ? 1 : 0, isComplete ? paidAt : null, id, req.user.id);
    });
    savePayment();

    res.status(201).json({ message: isComplete ? 'Borç tamamen ödendi' : 'Kısmi ödeme kaydedildi', is_paid: isComplete ? 1 : 0 });
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// DELETE /api/payables/:id/payments/:paymentId — undo one recorded payment
router.delete('/:id/payments/:paymentId', (req, res) => {
  try {
    const { id, paymentId } = req.params;
    const item = db.prepare('SELECT * FROM payables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) return res.status(404).json({ error: 'Verecek bulunamadı' });
    const payment = db.prepare('SELECT * FROM payable_payments WHERE id = ? AND payable_id = ? AND user_id = ?').get(paymentId, id, req.user.id);
    if (!payment) return res.status(404).json({ error: 'Ödeme kaydı bulunamadı' });

    const undoPayment = db.transaction(() => {
      db.prepare('DELETE FROM payable_payments WHERE id = ? AND payable_id = ? AND user_id = ?').run(paymentId, id, req.user.id);
      const remainingPaid = db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM payable_payments WHERE payable_id = ? AND user_id = ?').get(id, req.user.id).total;
      const isComplete = Number(remainingPaid) >= Number(item.amount) - 0.005;
      db.prepare(`UPDATE payables SET is_paid = ?, paid_at = CASE WHEN ? THEN (SELECT MAX(paid_at) FROM payable_payments WHERE payable_id = ? AND user_id = ?) ELSE NULL END WHERE id = ? AND user_id = ?`)
        .run(isComplete ? 1 : 0, isComplete ? 1 : 0, id, req.user.id, id, req.user.id);
    });
    undoPayment();
    res.json({ message: 'Ödeme kaydı geri alındı' });
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// PUT /api/payables/:id/unpay — undo the latest payment, or reopen a legacy paid record
router.put('/:id/unpay', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM payables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) return res.status(404).json({ error: 'Verecek bulunamadı' });
    if (item.is_installment) return res.status(400).json({ error: 'Taksitli kayıt için taksit geri alma işlemini kullanın' });

    const undoLatest = db.transaction(() => {
      const latestPayment = db.prepare('SELECT id FROM payable_payments WHERE payable_id = ? AND user_id = ? ORDER BY paid_at DESC, id DESC LIMIT 1').get(id, req.user.id);
      if (latestPayment) db.prepare('DELETE FROM payable_payments WHERE id = ? AND user_id = ?').run(latestPayment.id, req.user.id);
      const remainingPaid = db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM payable_payments WHERE payable_id = ? AND user_id = ?').get(id, req.user.id).total;
      const isComplete = Number(remainingPaid) >= Number(item.amount) - 0.005;
      db.prepare(`UPDATE payables SET is_paid = ?, paid_at = CASE WHEN ? THEN (SELECT MAX(paid_at) FROM payable_payments WHERE payable_id = ? AND user_id = ?) ELSE NULL END WHERE id = ? AND user_id = ?`)
        .run(isComplete ? 1 : 0, isComplete ? 1 : 0, id, req.user.id, id, req.user.id);
    });
    undoLatest();
    res.json({ message: 'Son ödeme geri alındı' });
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// PUT /api/payables/:id/pay — Ödendi
router.put('/:id/pay', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM payables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) {
      return res.status(404).json({ error: 'Verecek bulunamadı' });
    }

    if (!item.is_installment && !item.is_paid) {
      const paidSoFar = db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM payable_payments WHERE payable_id = ? AND user_id = ?').get(id, req.user.id).total;
      const remaining = Math.round(((Number(item.amount) || 0) - Number(paidSoFar || 0)) * 100) / 100;
      const settle = db.transaction(() => {
        if (remaining > 0) {
          db.prepare('INSERT INTO payable_payments (user_id, payable_id, amount, paid_at) VALUES (?, ?, ?, date(\'now\'))')
            .run(req.user.id, id, remaining);
        }
        db.prepare('UPDATE payables SET is_paid = 1, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE id = ? AND user_id = ?').run(id, req.user.id);
      });
      settle();
    } else {
      db.prepare('UPDATE payables SET is_paid = 1, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE id = ? AND user_id = ?').run(id, req.user.id);
    }

    const updated = db.prepare('SELECT * FROM payables WHERE id = ?').get(id);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// PUT /api/payables/:id/pay-installment — Taksit öde
router.put('/:id/pay-installment', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM payables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) {
      return res.status(404).json({ error: 'Verecek bulunamadı' });
    }

    if (!item.is_installment) {
      return res.status(400).json({ error: 'Bu kayıt taksitli değil' });
    }

    if (item.paid_installments >= item.total_installments) {
      return res.status(400).json({ error: 'Tüm taksitler zaten ödenmiş' });
    }

    const newPaid = item.paid_installments + 1;
    const isComplete = newPaid >= item.total_installments ? 1 : 0;

    db.prepare('UPDATE payables SET paid_installments = ?, is_paid = ?, paid_at = CASE WHEN ? THEN COALESCE(paid_at, CURRENT_TIMESTAMP) ELSE NULL END WHERE id = ? AND user_id = ?')
      .run(newPaid, isComplete, isComplete, id, req.user.id);

    const updated = db.prepare('SELECT * FROM payables WHERE id = ?').get(id);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// PUT /api/payables/:id/unpay-installment — Taksit ödemesini geri al
router.put('/:id/unpay-installment', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM payables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) {
      return res.status(404).json({ error: 'Verecek bulunamadı' });
    }

    if (!item.is_installment) {
      return res.status(400).json({ error: 'Bu kayıt taksitli değil' });
    }

    if (item.paid_installments <= 0) {
      return res.status(400).json({ error: 'Geri alınacak ödenmiş taksit bulunmuyor' });
    }

    const newPaid = Math.max(0, item.paid_installments - 1);
    const isComplete = 0;

    db.prepare('UPDATE payables SET paid_installments = ?, is_paid = ?, paid_at = NULL WHERE id = ? AND user_id = ?')
      .run(newPaid, isComplete, id, req.user.id);

    const updated = db.prepare('SELECT * FROM payables WHERE id = ?').get(id);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

module.exports = router;
