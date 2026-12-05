const express = require('express');
const router = express.Router();
const db = require('../database');
const { authMiddleware } = require('../middleware/auth');

router.use(authMiddleware);

// GET /api/receivables
router.get('/', (req, res) => {
  try {
    const receivables = db.prepare('SELECT * FROM receivables WHERE user_id = ? ORDER BY due_date ASC').all(req.user.id);
    const payments = db.prepare('SELECT id, receivable_id, amount, received_at FROM receivable_payments WHERE user_id = ? ORDER BY received_at ASC, id ASC').all(req.user.id);
    const paymentsByReceivable = new Map();
    payments.forEach(payment => {
      if (!paymentsByReceivable.has(payment.receivable_id)) paymentsByReceivable.set(payment.receivable_id, []);
      paymentsByReceivable.get(payment.receivable_id).push(payment);
    });
    res.json(receivables.map(item => {
      const itemPayments = paymentsByReceivable.get(item.id) || [];
      return { ...item, payments: itemPayments, partial_received: itemPayments.reduce((sum, payment) => sum + Number(payment.amount || 0), 0) };
    }));
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// POST /api/receivables
router.post('/', (req, res) => {
  try {
    const { person_name, amount, description, due_date, is_received, is_installment, total_installments, paid_installments, installment_amount } = req.body;

    if (!person_name || amount === undefined) {
      return res.status(400).json({ error: 'Kişi adı ve tutar gerekli' });
    }

    const instAmount = is_installment ? (installment_amount || (amount / (total_installments || 1))) : 0;

    const result = db.prepare(`
      INSERT INTO receivables (user_id, person_name, amount, description, due_date, is_received, is_installment, total_installments, paid_installments, installment_amount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      req.user.id, person_name, amount, description || null, due_date || null,
      is_received || 0,
      is_installment ? 1 : 0,
      total_installments || 1,
      paid_installments || 0,
      instAmount
    );

    const receivable = db.prepare('SELECT * FROM receivables WHERE id = ?').get(result.lastInsertRowid);
    if (is_received) {
      db.prepare('UPDATE receivables SET received_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?').run(result.lastInsertRowid, req.user.id);
    }
    res.status(201).json(receivable);
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// PUT /api/receivables/:id
router.put('/:id', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM receivables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) {
      return res.status(404).json({ error: 'Alacak bulunamadı' });
    }

    const { person_name, amount, description, due_date, is_received, is_installment, total_installments, paid_installments, installment_amount } = req.body;

    const newAmount = amount !== undefined ? Number(amount) : Number(item.amount);
    const paidSoFar = db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM receivable_payments WHERE receivable_id = ? AND user_id = ?').get(id, req.user.id).total;
    if (!item.is_installment && newAmount + 0.005 < Number(paidSoFar || 0)) {
      return res.status(400).json({ error: 'Tutar, tahsil edilen toplamdan az olamaz' });
    }

    db.prepare(`
      UPDATE receivables SET person_name = ?, amount = ?, description = ?, due_date = ?, is_received = ?,
      is_installment = ?, total_installments = ?, paid_installments = ?, installment_amount = ?
      WHERE id = ? AND user_id = ?
    `).run(
      person_name || item.person_name,
      amount !== undefined ? amount : item.amount,
      description !== undefined ? description : item.description,
      due_date || item.due_date,
      is_received !== undefined ? is_received : item.is_received,
      is_installment !== undefined ? (is_installment ? 1 : 0) : item.is_installment,
      total_installments !== undefined ? total_installments : item.total_installments,
      paid_installments !== undefined ? paid_installments : item.paid_installments,
      installment_amount !== undefined ? installment_amount : item.installment_amount,
      id, req.user.id
    );

    if (is_received !== undefined) {
      db.prepare(`UPDATE receivables SET received_at = CASE WHEN ? THEN COALESCE(received_at, CURRENT_TIMESTAMP) ELSE NULL END WHERE id = ? AND user_id = ?`)
        .run(is_received ? 1 : 0, id, req.user.id);
    }

    const updated = db.prepare('SELECT * FROM receivables WHERE id = ?').get(id);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// DELETE /api/receivables/:id
router.delete('/:id', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM receivables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) {
      return res.status(404).json({ error: 'Alacak bulunamadı' });
    }

    db.prepare('DELETE FROM receivables WHERE id = ? AND user_id = ?').run(id, req.user.id);
    res.json({ message: 'Alacak silindi' });
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// POST /api/receivables/:id/payments — record an arbitrary partial collection
router.post('/:id/payments', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM receivables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) return res.status(404).json({ error: 'Alacak bulunamadı' });
    if (item.is_installment) return res.status(400).json({ error: 'Bu kayıt taksitli; taksit tahsil et düğmesini kullanın' });
    if (item.is_received) return res.status(400).json({ error: 'Bu alacak zaten tamamen tahsil edilmiş' });

    const amount = Math.round((Number(req.body.amount) + Number.EPSILON) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Tahsilat tutarı sıfırdan büyük olmalı' });
    const receivedAt = String(req.body.paid_at || new Date().toISOString().slice(0, 10));
    const parsedDate = new Date(`${receivedAt}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(receivedAt) || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== receivedAt) {
      return res.status(400).json({ error: 'Geçerli bir tahsilat tarihi girin' });
    }

    const receivedSoFar = db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM receivable_payments WHERE receivable_id = ? AND user_id = ?').get(id, req.user.id).total;
    const remaining = Math.round(((Number(item.amount) || 0) - Number(receivedSoFar || 0)) * 100) / 100;
    if (amount > remaining) return res.status(400).json({ error: `Tahsilat kalan alacaktan fazla olamaz (${remaining.toFixed(2)})` });

    const newReceivedTotal = Math.round((Number(receivedSoFar || 0) + amount) * 100) / 100;
    const isComplete = newReceivedTotal >= Number(item.amount) - 0.005;
    const savePayment = db.transaction(() => {
      db.prepare('INSERT INTO receivable_payments (user_id, receivable_id, amount, received_at) VALUES (?, ?, ?, ?)')
        .run(req.user.id, id, amount, receivedAt);
      db.prepare('UPDATE receivables SET is_received = ?, received_at = ? WHERE id = ? AND user_id = ?')
        .run(isComplete ? 1 : 0, isComplete ? receivedAt : null, id, req.user.id);
    });
    savePayment();
    res.status(201).json({ message: isComplete ? 'Alacak tamamen tahsil edildi' : 'Kısmi tahsilat kaydedildi', is_received: isComplete ? 1 : 0 });
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

router.delete('/:id/payments/:paymentId', (req, res) => {
  try {
    const { id, paymentId } = req.params;
    const item = db.prepare('SELECT * FROM receivables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) return res.status(404).json({ error: 'Alacak bulunamadı' });
    const payment = db.prepare('SELECT id FROM receivable_payments WHERE id = ? AND receivable_id = ? AND user_id = ?').get(paymentId, id, req.user.id);
    if (!payment) return res.status(404).json({ error: 'Tahsilat kaydı bulunamadı' });

    const undoPayment = db.transaction(() => {
      db.prepare('DELETE FROM receivable_payments WHERE id = ? AND receivable_id = ? AND user_id = ?').run(paymentId, id, req.user.id);
      const remainingReceived = db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM receivable_payments WHERE receivable_id = ? AND user_id = ?').get(id, req.user.id).total;
      const isComplete = Number(remainingReceived) >= Number(item.amount) - 0.005;
      db.prepare(`UPDATE receivables SET is_received = ?, received_at = CASE WHEN ? THEN (SELECT MAX(received_at) FROM receivable_payments WHERE receivable_id = ? AND user_id = ?) ELSE NULL END WHERE id = ? AND user_id = ?`)
        .run(isComplete ? 1 : 0, isComplete ? 1 : 0, id, req.user.id, id, req.user.id);
    });
    undoPayment();
    res.json({ message: 'Tahsilat kaydı geri alındı' });
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

router.put('/:id/unreceive', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM receivables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) return res.status(404).json({ error: 'Alacak bulunamadı' });
    if (item.is_installment) return res.status(400).json({ error: 'Taksitli kayıt için taksit geri alma işlemini kullanın' });

    const undoLatest = db.transaction(() => {
      const latestPayment = db.prepare('SELECT id FROM receivable_payments WHERE receivable_id = ? AND user_id = ? ORDER BY received_at DESC, id DESC LIMIT 1').get(id, req.user.id);
      if (latestPayment) db.prepare('DELETE FROM receivable_payments WHERE id = ? AND user_id = ?').run(latestPayment.id, req.user.id);
      const remainingReceived = db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM receivable_payments WHERE receivable_id = ? AND user_id = ?').get(id, req.user.id).total;
      const isComplete = Number(remainingReceived) >= Number(item.amount) - 0.005;
      db.prepare(`UPDATE receivables SET is_received = ?, received_at = CASE WHEN ? THEN (SELECT MAX(received_at) FROM receivable_payments WHERE receivable_id = ? AND user_id = ?) ELSE NULL END WHERE id = ? AND user_id = ?`)
        .run(isComplete ? 1 : 0, isComplete ? 1 : 0, id, req.user.id, id, req.user.id);
    });
    undoLatest();
    res.json({ message: 'Son tahsilat geri alındı' });
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// PUT /api/receivables/:id/receive — Tahsil edildi
router.put('/:id/receive', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM receivables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) {
      return res.status(404).json({ error: 'Alacak bulunamadı' });
    }

    if (!item.is_installment && !item.is_received) {
      const receivedSoFar = db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM receivable_payments WHERE receivable_id = ? AND user_id = ?').get(id, req.user.id).total;
      const remaining = Math.round(((Number(item.amount) || 0) - Number(receivedSoFar || 0)) * 100) / 100;
      const settle = db.transaction(() => {
        if (remaining > 0) {
          db.prepare('INSERT INTO receivable_payments (user_id, receivable_id, amount, received_at) VALUES (?, ?, ?, date(\'now\'))')
            .run(req.user.id, id, remaining);
        }
        db.prepare('UPDATE receivables SET is_received = 1, received_at = COALESCE(received_at, CURRENT_TIMESTAMP) WHERE id = ? AND user_id = ?').run(id, req.user.id);
      });
      settle();
    } else {
      db.prepare('UPDATE receivables SET is_received = 1, received_at = COALESCE(received_at, CURRENT_TIMESTAMP) WHERE id = ? AND user_id = ?').run(id, req.user.id);
    }

    const updated = db.prepare('SELECT * FROM receivables WHERE id = ?').get(id);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// PUT /api/receivables/:id/pay-installment — Taksit tahsil et
router.put('/:id/pay-installment', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM receivables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) {
      return res.status(404).json({ error: 'Alacak bulunamadı' });
    }

    if (!item.is_installment) {
      return res.status(400).json({ error: 'Bu kayıt taksitli değil' });
    }

    if (item.paid_installments >= item.total_installments) {
      return res.status(400).json({ error: 'Tüm taksitler zaten tahsil edilmiş' });
    }

    const newPaid = item.paid_installments + 1;
    const isComplete = newPaid >= item.total_installments ? 1 : 0;

    db.prepare('UPDATE receivables SET paid_installments = ?, is_received = ?, received_at = CASE WHEN ? THEN COALESCE(received_at, CURRENT_TIMESTAMP) ELSE NULL END WHERE id = ? AND user_id = ?')
      .run(newPaid, isComplete, isComplete, id, req.user.id);

    const updated = db.prepare('SELECT * FROM receivables WHERE id = ?').get(id);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

// PUT /api/receivables/:id/unpay-installment — Taksit tahsilatını geri al
router.put('/:id/unpay-installment', (req, res) => {
  try {
    const { id } = req.params;
    const item = db.prepare('SELECT * FROM receivables WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) {
      return res.status(404).json({ error: 'Alacak bulunamadı' });
    }

    if (!item.is_installment) {
      return res.status(400).json({ error: 'Bu kayıt taksitli değil' });
    }

    if (item.paid_installments <= 0) {
      return res.status(400).json({ error: 'Geri alınacak tahsil edilmiş taksit bulunmuyor' });
    }

    const newPaid = Math.max(0, item.paid_installments - 1);
    const isComplete = 0;

    db.prepare('UPDATE receivables SET paid_installments = ?, is_received = ?, received_at = NULL WHERE id = ? AND user_id = ?')
      .run(newPaid, isComplete, id, req.user.id);

    const updated = db.prepare('SELECT * FROM receivables WHERE id = ?').get(id);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Sunucu hatası: ' + err.message });
  }
});

module.exports = router;
