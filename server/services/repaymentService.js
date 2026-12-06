const { pool } = require('../config/database');
const memberLoans = require('./memberLoanService');
const { generateReceiptNumber, nowLocal, isoDate } = require('../utils/helpers');

const PAYMENT_MODES   = ['cash', 'mobile_money', 'bank'];
const MOBILE_PROVIDERS = ['mpesa', 'tigopesa', 'airtelmoney', 'halopesa'];

async function findAll() {
  const [rows] = await pool.query(`
    SELECT r.*, l.loan_amount, l.total_payable,
           c.full_name AS customer_name,
           u.name      AS recorded_by
    FROM repayments r
    JOIN loans l     ON l.id = r.loan_id
    JOIN customers c ON c.id = l.customer_id
    LEFT JOIN users u ON u.id = r.created_by
    ORDER BY r.payment_date DESC, r.paid_at DESC, r.created_at DESC
  `);
  return rows;
}

async function findByLoan(loanId) {
  const [rows] = await pool.query(
    `SELECT r.*, u.name AS recorded_by
     FROM repayments r
     LEFT JOIN users u ON u.id = r.created_by
     WHERE r.loan_id = ?
     ORDER BY r.payment_date DESC, r.paid_at DESC`,
    [loanId]
  );
  return rows;
}

async function findById(id) {
  const [rows] = await pool.query(`
    SELECT r.*, l.loan_amount, l.total_payable, l.balance AS loan_balance,
           c.full_name AS customer_name, c.phone AS customer_phone, c.address AS customer_address,
           u.name AS recorded_by
    FROM repayments r
    JOIN loans l     ON l.id = r.loan_id
    JOIN customers c ON c.id = l.customer_id
    LEFT JOIN users u ON u.id = r.created_by
    WHERE r.id = ?
  `, [id]);
  return rows[0] || null;
}

/**
 * Post a repayment.
 *
 * Mobile money: the client sends `amount_sent`; the agent fee (makato) is
 * recorded separately in `agent_fee` and the loan is credited with
 * amount_sent − agent_fee. Fees never count as loan collection.
 *
 * Timestamp: `paid_at` ('YYYY-MM-DD HH:mm:ss', Tanzania time) is stored as-is.
 * When omitted, today's payments get the current time; backdated payments
 * without a time keep a NULL time rather than an invented one.
 */
async function create({
  loan_id, amount, payment_date, paid_at, notes, created_by,
  payment_mode, mobile_provider, amount_sent, agent_fee, group_member_id = null,
}) {
  const mode      = PAYMENT_MODES.includes(payment_mode) ? payment_mode : 'cash';
  const isMobile  = mode === 'mobile_money';
  const sent      = isMobile ? parseFloat(parseFloat(amount_sent).toFixed(2)) : null;
  const fee       = isMobile ? parseFloat(parseFloat(agent_fee || 0).toFixed(2)) : 0;
  const payAmount = isMobile ? parseFloat((sent - fee).toFixed(2)) : parseFloat(amount);
  const provider  = isMobile && MOBILE_PROVIDERS.includes(mobile_provider) ? mobile_provider : null;

  const localNow  = nowLocal();
  const localDate = localNow.slice(0, 10);
  const paidAt    = paid_at || (!payment_date || payment_date === localDate ? localNow : null);
  const pDate     = paid_at ? paid_at.slice(0, 10) : (payment_date || localDate);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[loan]] = await conn.query('SELECT * FROM loans WHERE id = ? FOR UPDATE', [loan_id]);
    if (!loan)                           throw Object.assign(new Error('Loan not found'), { status: 404 });
    if (loan.status === 'paid')          throw Object.assign(new Error('Loan is already fully paid'), { status: 400 });
    if (!(payAmount > 0))                throw Object.assign(new Error('Amount credited to the loan must be greater than zero'), { status: 400 });
    if (payAmount > parseFloat(loan.balance)) {
      throw Object.assign(
        new Error(`Amount exceeds outstanding balance of ${loan.balance}`),
        { status: 400, balance: loan.balance }
      );
    }

    /*
     * Member-level payment inside a group loan: the member must hold an agreed
     * share on THIS loan. The loan itself is credited exactly as before.
     */
    let memberId = null;
    if (group_member_id != null && String(group_member_id) !== '') {
      if (loan.loan_type !== 'group') {
        throw Object.assign(new Error('Only group loans accept member payments'), { status: 400 });
      }
      const alloc = await memberLoans.findAllocation(conn, loan_id, Number(group_member_id));
      if (!alloc) {
        throw Object.assign(new Error('That member has no agreed share on this loan'), { status: 404 });
      }
      memberId = Number(group_member_id);
    }

    const receiptNumber  = generateReceiptNumber();
    const newAmountPaid  = parseFloat(loan.amount_paid) + payAmount;
    const newBalance     = Math.max(
      parseFloat((parseFloat(loan.total_payable) - newAmountPaid).toFixed(2)),
      0
    );
    const newStatus      = newBalance <= 0 ? 'paid' : 'active';

    const [repResult] = await conn.query(
      `INSERT INTO repayments
         (loan_id, amount, payment_date, paid_at, receipt_number, notes, created_by,
          payment_mode, mobile_provider, amount_sent, agent_fee, group_member_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [loan_id, payAmount, pDate, paidAt, receiptNumber, notes || null, created_by,
       mode, provider, sent, fee, memberId]
    );
    await conn.query(
      'UPDATE loans SET amount_paid=?, balance=?, status=? WHERE id=?',
      [newAmountPaid, newBalance, newStatus, loan_id]
    );

    // Group refundable incentive: earned only when the loan is fully repaid by its due date
    let refundStatus = loan.refund_status ?? null;
    if (newStatus === 'paid' && loan.loan_type === 'group' && loan.refund_status === 'pending') {
      const due = isoDate(loan.due_date);
      refundStatus = due && pDate <= due ? 'eligible' : 'forfeited';
      await conn.query('UPDATE loans SET refund_status = ? WHERE id = ?', [refundStatus, loan_id]);
    }
    /* Per-member incentive: decided from that member's own target */
    let memberRefund = null;
    if (memberId != null) {
      memberRefund = await memberLoans.settleMemberRefund(conn, {
        loanId: loan_id, memberId, dueDate: loan.due_date, paymentDate: pDate,
      });
    }

    await conn.commit();

    const [[repayment]] = await conn.query('SELECT * FROM repayments WHERE id = ?', [repResult.insertId]);
    return {
      ...repayment,
      new_balance: newBalance,
      loan_status: newStatus,
      refund_status: refundStatus,
      member_refund_status: memberRefund,
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Re-derive a loan from its repayment ledger (inside a transaction):
 * amount_paid, balance, status, and the group refund incentives.
 * Refunds already paid out are never touched.
 */
async function recalcLoan(conn, loanId) {
  const [[loan]] = await conn.query('SELECT * FROM loans WHERE id = ? FOR UPDATE', [loanId]);
  const [[sum]]  = await conn.query(
    'SELECT COALESCE(SUM(amount),0) AS paid, MAX(payment_date) AS last_date FROM repayments WHERE loan_id = ?', [loanId]);
  const paid    = parseFloat(parseFloat(sum.paid).toFixed(2));
  const balance = Math.max(parseFloat((parseFloat(loan.total_payable) - paid).toFixed(2)), 0);
  const status  = balance <= 0 ? 'paid' : (loan.status === 'paid' ? 'active' : loan.status);
  await conn.query('UPDATE loans SET amount_paid=?, balance=?, status=? WHERE id=?', [paid, balance, status, loanId]);

  const due  = isoDate(loan.due_date);
  const last = isoDate(sum.last_date);
  let refundStatus = loan.refund_status ?? null;
  if (loan.loan_type === 'group' && ['pending', 'eligible', 'forfeited'].includes(refundStatus)) {
    refundStatus = status === 'paid' ? (due && last && last > due ? 'forfeited' : 'eligible') : 'pending';
    await conn.query('UPDATE loans SET refund_status = ? WHERE id = ?', [refundStatus, loanId]);
  }

  // Per-member incentives follow each member's own target
  const [members] = await conn.query(
    'SELECT group_member_id, agreed_share, refund_status FROM group_loan_members WHERE loan_id = ?', [loanId]);
  for (const m of members) {
    if (!['pending', 'eligible', 'forfeited'].includes(m.refund_status)) continue;
    const [[t]] = await conn.query(
      'SELECT COALESCE(SUM(amount),0) AS paid, MAX(payment_date) AS last_date FROM repayments WHERE loan_id = ? AND group_member_id = ?',
      [loanId, m.group_member_id]);
    const share = parseFloat(m.agreed_share), mLast = isoDate(t.last_date);
    let next = 'pending';
    if (share > 0 && parseFloat(t.paid) >= share) next = due && mLast > due ? 'forfeited' : 'eligible';
    else if (due && mLast && mLast > due) next = 'forfeited';
    if (next !== m.refund_status) {
      await conn.query('UPDATE group_loan_members SET refund_status = ? WHERE loan_id = ? AND group_member_id = ?',
        [next, loanId, m.group_member_id]);
    }
  }
  return { loan_status: status, new_balance: balance, amount_paid: paid, refund_status: refundStatus };
}

/** Admin correction of a posted repayment (amount credited, date, notes). */
async function update(id, { amount, payment_date, notes }) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[rep]] = await conn.query('SELECT * FROM repayments WHERE id = ? FOR UPDATE', [id]);
    if (!rep) { await conn.rollback(); return null; }
    const [[loan]] = await conn.query('SELECT total_payable FROM loans WHERE id = ? FOR UPDATE', [rep.loan_id]);

    const newAmount = amount != null && amount !== '' ? parseFloat(parseFloat(amount).toFixed(2)) : parseFloat(rep.amount);
    if (!(newAmount > 0)) throw Object.assign(new Error('Amount must be greater than zero'), { status: 400 });
    const [[others]] = await conn.query(
      'SELECT COALESCE(SUM(amount),0) AS s FROM repayments WHERE loan_id = ? AND id <> ?', [rep.loan_id, id]);
    if (parseFloat(others.s) + newAmount > parseFloat(loan.total_payable) + 0.005) {
      throw Object.assign(new Error('Total repayments cannot exceed the total payable of the loan'), { status: 400 });
    }

    const pDate  = payment_date || isoDate(rep.payment_date);
    const paidAt = payment_date && payment_date !== isoDate(rep.payment_date) ? null : rep.paid_at;
    const sent   = rep.payment_mode === 'mobile_money'
      ? parseFloat((newAmount + parseFloat(rep.agent_fee || 0)).toFixed(2)) : rep.amount_sent;
    await conn.query(
      'UPDATE repayments SET amount=?, amount_sent=?, payment_date=?, paid_at=?, notes=? WHERE id=?',
      [newAmount, sent, pDate, paidAt, notes !== undefined ? (notes || null) : rep.notes, id]
    );
    const result = await recalcLoan(conn, rep.loan_id);
    await conn.commit();
    return { ...(await findById(id)), ...result };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** Admin removal of an erroneous repayment. */
async function remove(id) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[rep]] = await conn.query('SELECT * FROM repayments WHERE id = ? FOR UPDATE', [id]);
    if (!rep) { await conn.rollback(); return null; }
    await conn.query('DELETE FROM repayments WHERE id = ?', [id]);
    const result = await recalcLoan(conn, rep.loan_id);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { PAYMENT_MODES, MOBILE_PROVIDERS, findAll, findByLoan, findById, create, update, remove };
