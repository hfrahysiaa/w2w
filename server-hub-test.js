// Server ujian untuk modul Pickup + Hub Staff SAHAJA (hanya guna Oracle anda).
// Tidak menyambung MariaDB / SQL Server / PostgreSQL rakan semasa permulaan.
// Jalankan:  node server-hub-test.js     Buka:  http://localhost:3004/dev-login
require('dotenv').config();
const path = require('path');
const express = require('express');
const session = require('express-session');

const app = express();
app.use(express.json());
app.use(session({
    secret: process.env.SESSION_SECRET || 'dev-secret',
    resave: false,
    saveUninitialized: false
}));

app.use('/api/pickup', require('./pages/api/pickup/pickup.js'));
app.use(express.static(path.join(__dirname, 'public')));

// Log masuk palsu (ujian sahaja): tetapkan sessionStorage w2wUser lalu ke dashboard
app.get('/dev-login', (req, res) => {
    res.send(`<!DOCTYPE html><meta charset="utf-8"><title>Dev login</title>
<body style="font-family:sans-serif;max-width:420px;margin:60px auto">
<h2>Dev login (ujian sahaja)</h2>
<p><button id="b" style="padding:12px 20px;font-size:16px">Masuk sebagai Hub Staff</button></p>
<script>
document.getElementById('b').onclick = function () {
  sessionStorage.setItem('w2wUser', JSON.stringify({
    role: 'Hub Staff', fullName: 'Hub Staff Test', staffID: 1
  }));
  location.href = '/hub-staff/hub-staff-dashboard.html';
};
</script></body>`);
});

const PORT = process.env.PICKUP_TEST_PORT || 3004;
app.listen(PORT, () => {
    console.log('Hub test server: http://localhost:' + PORT + '/dev-login');
});
