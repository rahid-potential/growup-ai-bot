// Checks the Gmail settings used for "Forgot password" and sends one test email to the sending address itself.
// Run: npm run test:email   (reads SMTP_USER, SMTP_PASS and MAIL_FROM from .env)
import nodemailer from 'nodemailer';

const user = String(process.env.SMTP_USER || '').trim();
const pass = String(process.env.SMTP_PASS || '').replace(/\s+/g, '');
if (!user || !pass) {
  console.error('Set SMTP_USER and SMTP_PASS in .env first.');
  process.exit(1);
}
if (pass.length !== 16) console.warn(`Note: SMTP_PASS has ${pass.length} letters; a Google app password has 16.`);

const transport = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
try {
  await transport.verify();
  console.log('Gmail sign-in: OK');
  const code = String(Math.floor(Math.random() * 1e6)).padStart(6, '0');
  const info = await transport.sendMail({
    from: process.env.MAIL_FROM || `GrowUp AI <${user}>`,
    to: user,
    subject: `${code} is your GrowUp AI password reset code (test)`,
    text: `This is a test of the GrowUp AI password reset email. Test code: ${code}\n\nআপনার GrowUp AI পাসওয়ার্ড রিসেট কোড (পরীক্ষা): ${code}`,
  });
  console.log(`Test email sent to the SMTP_USER inbox (accepted: ${info.accepted.length}). Test code: ${code}`);
} catch (error) {
  console.error(`Failed: ${error.message}`);
  if (/535|Username and Password not accepted|BadCredentials/i.test(error.message)) {
    console.error('Gmail refused the login: check SMTP_USER is the full Gmail address and SMTP_PASS is the 16-letter app password.');
  }
  process.exit(1);
}
