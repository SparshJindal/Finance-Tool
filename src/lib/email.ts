import { Resend } from 'resend';
import { prisma } from './db';
import { marked } from 'marked';
import { generateDailyBrief } from './providers/summary';

export async function sendDigest(userId: string, email: string) {
  console.log(`[sendDigest] Starting email delivery process for ${email}...`);
  const generated = await generateDailyBrief(userId);
  if (!generated) {
    console.log('[sendDigest] No new findings; skipping email.');
    return { success: true, skipped: true, reason: 'no_new_findings' } as const;
  }
  const { brief, findingIds } = generated;

  const resendKey = process.env.RESEND_API_KEY;

  if (!resendKey) {
    throw new Error('RESEND_API_KEY is not configured.');
  }

  const resend = new Resend(resendKey);

  // Render the exact brief generated for this delivery, never a previous saved row.
  const htmlContent = await marked.parse(brief.content);

  // Provide basic styling for email clients
  const styledHtml = `
    <html>
      <body style="font-family: Arial, sans-serif; color: #333; line-height: 1.6; max-width: 600px; margin: 0 auto; padding: 20px;">
        <h1 style="color: #111; border-bottom: 1px solid #eee; padding-bottom: 10px;">Market Intelligence Dispatch</h1>
        <div style="margin-top: 20px;">
          ${htmlContent}
        </div>
        <p style="margin-top: 40px; font-size: 12px; color: #888;">
          Generated automatically by coranto
        </p>
      </body>
    </html>
  `;

  const dateStr = brief.createdAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const subject = `coranto Dispatch - ${dateStr}`;

  console.log(`[sendDigest] Dispatching email to ${email}...`);

  // 4. Send via Resend
  const { data, error } = await resend.emails.send({
    from: 'coranto <onboarding@resend.dev>',
    to: email,
    subject: subject,
    html: styledHtml,
  });

  if (error) {
    console.error('[sendDigest] Resend failed:', error);
    throw new Error(error.message);
  }

  if (!data?.id) {
    throw new Error('Resend did not return an accepted email ID.');
  }
  console.log(`[sendDigest] Successfully sent email. ID: ${data.id}`);

  // 5. Mark as delivered
  if (findingIds.length > 0) {
    await prisma.finding.updateMany({
      where: { id: { in: findingIds }, delivered: false, holding: { userId } },
      data: { delivered: true }
    });
    console.log(`[sendDigest] Marked ${findingIds.length} findings as delivered.`);
  }

  return { success: true, skipped: false, emailId: data.id } as const;
}
