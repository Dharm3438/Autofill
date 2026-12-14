// The WhatsApp message that carries a customer's signing link
// (components/SigningLinkModal.jsx).
import { fmtLocalDay } from './format'

const COMPANY = 'Rajlaxmi Agency'

// "ramesh.patil@gmail.com" -> "ra****@gmail.com": enough for the customer to
// know which inbox to check, without the whole address in a chat.
export function maskEmail(email) {
  const [user, domain] = String(email || '').split('@')
  if (!domain) return ''
  return `${user.slice(0, 2)}****@${domain}`
}

export function signingMessage(link) {
  const lines = [
    `Namaskar ${link.customer_name || ''},`.replace(' ,', ','),
    '',
    'Your solar installation documents are ready for review and signing.',
    'Please open this link, check the documents and sign:',
    link.url,
    '',
    // Left out when the server has the OTP switched off (SIGNING_OTP_REQUIRED=false).
    ...(link.otp_required === false ? [] : [
      `When you open it, a 6-digit code (OTP) will be sent to your email${link.email ? ` (${maskEmail(link.email)})` : ''}.`,
    ]),
    `This link is valid till ${fmtLocalDay(link.expires_at)}.`,
    '',
    `– ${COMPANY}`,
  ]
  return lines.join('\n')
}
