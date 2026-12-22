const pool = require('./mysql');
const { toPublicUser } = require('./user-serialize');

function safeUser(row) {
  return toPublicUser(row, { includePhotoData: false });
}

async function getUserById(id) {
  const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [id]);
  return rows[0] || null;
}

async function getAllUsers() {
  const [rows] = await pool.query('SELECT * FROM users');
  return rows;
}

async function setUserBalance(id, balance) {
  const rounded = Math.max(0, Math.round(balance * 100) / 100);
  await pool.query('UPDATE users SET `balance` = ? WHERE `id` = ?', [rounded, id]);
  return rounded;
}

async function adjustUserBalance(id, delta) {
  // Soma no próprio banco. Ler o saldo e regravar depois apagaria uma cobrança
  // ou ordem feita no mesmo instante.
  await pool.query(
    'UPDATE users SET `balance` = GREATEST(0, ROUND(`balance` + ?, 2)) WHERE `id` = ?', [delta, id]);
  const user = await getUserById(id);
  return user ? user.balance : null;
}

module.exports = { safeUser, getUserById, getAllUsers, setUserBalance, adjustUserBalance };
