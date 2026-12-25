import 'dotenv/config';
import { sendDigest } from '../src/lib/email';
import { prisma } from '../src/lib/db';

async function run() {
  console.log("=== Running Digest Generator ===");
  try {
    const users = await prisma.user.findMany();
    for (const user of users) {
      console.log(`=== Processing user ${user.email} ===`);
      const targetEmail = process.env.TEST_EMAIL || user.email;
      if (!targetEmail) {
        console.log(`=== No email for user ${user.id}, skipping email delivery. ===`);
        continue;
      }

      const result = await sendDigest(user.id, targetEmail);
      if (result.skipped) {
        console.log(`=== No new findings for ${user.id}; skipped. ===`);
      }
    }
    
    console.log("=== Digest Job Finished ===");
    process.exit(0);
  } catch (e: any) {
    console.error("❌ Digest Error:", e);
    process.exit(1);
  }
}

run();
