/** A delivery report as a mail server writes it (RFC 3464), the per-recipient block as given. */
export const report = (recipientBlock: string, type = "message/delivery-status") => `From: Mail Delivery System <mailer-daemon@mx.example>
To: me@storm.test
Subject: Undelivered Mail Returned to Sender
Message-ID: <bounce-1@mx.example>
MIME-Version: 1.0
Content-Type: multipart/report; report-type=delivery-status; boundary="B"

--B
Content-Type: text/plain

This is the mail system. I'm sorry to have to inform you that your message could not be delivered.
Final-Recipient: rfc822; someone-else@example.com

--B
Content-Type: ${type}

Reporting-MTA: dns; mx.example
Arrival-Date: Tue, 15 Dec 2026 10:00:00 +0000

${recipientBlock}

--B
Content-Type: text/rfc822-headers

From: me@storm.test
To: gone@example.com
Subject: Weekly links

--B--
`;
