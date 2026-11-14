/**
 * Social-host sign-up wording: server/auth.ts passes { social: isSocialHost(req) }
 * into the verify email (server/email.ts) and the welcome email
 * (server/account/billing-emails.ts → billing-email-templates.ts), so a sign-up on
 * social.<domain> gets ConstructHUB Social's copy and links back to that host, and a
 * main-site sign-up keeps today's emails. Pure — no server, no database, no SMTP.
 */
import { describe, expect, it } from "vitest";
import { verificationEmailMessage } from "./email";
import { socialWelcomeEmail, welcomeEmail } from "./account/billing-email-templates";
import { isSocialHost, SOCIAL_HOST } from "./site-context";

const SOCIAL_BASE = "https://social.constructhub.us";
const MAIN_BASE = "https://constructhub.us";

describe("the host picks the wording", () => {
  it("social.<domain> is the social host; the apex and the CRM portal are not", () => {
    expect(isSocialHost({ headers: { host: SOCIAL_HOST } })).toBe(true);
    expect(isSocialHost({ headers: { host: "constructhub.us" } })).toBe(false);
    expect(isSocialHost({ headers: { host: "portal.constructhub.us" } })).toBe(false);
  });
});

describe("verify email", () => {
  it("on the social host it is ConstructHUB Social's, with the link back to that host", () => {
    const msg = verificationEmailMessage("new@example.invalid", "tok123", SOCIAL_BASE, { social: true });
    expect(msg.subject).toBe("Verify your email — ConstructHUB Social");
    expect(msg.from).toContain("ConstructHUB Social");
    expect(msg.html).toContain(">ConstructHUB Social<");
    expect(msg.html).toContain("Social Media Suite");
    expect(msg.html).toContain(`${SOCIAL_BASE}/api/auth/verify-email?token=tok123`);
    expect(msg.html).not.toContain("Contractor Services Platform");
  });

  it("on the main site it is unchanged", () => {
    const msg = verificationEmailMessage("new@example.invalid", "tok123", MAIN_BASE);
    expect(msg.subject).toBe("Verify your email — ConstructHUB");
    expect(msg.from).toContain(`"ConstructHUB"`);
    expect(msg.html).toContain("Contractor Services Platform");
    expect(msg.html).toContain(`${MAIN_BASE}/api/auth/verify-email?token=tok123`);
  });
});

describe("welcome email", () => {
  it("the social one names ConstructHUB Social and lays out its three first steps", () => {
    const msg = socialWelcomeEmail({ displayName: "Sam Roofer", email: "sam@example.invalid", baseUrl: SOCIAL_BASE });
    expect(msg.subject).toBe("Welcome to ConstructHUB Social, Sam Roofer");
    for (const part of [msg.html, msg.text]) {
      expect(part).toContain("Add your brand");
      expect(part).toContain("Connect your social accounts");
      expect(part).toContain("Publish your first post");
    }
    expect(msg.text).toMatch(/1\. Add your brand/);
    expect(msg.text).toMatch(/2\. Connect your social accounts/);
    expect(msg.text).toMatch(/3\. Publish your first post/);
    // Every step links to a page the social host answers (shared/social-site.ts).
    for (const path of ["/brands", "/social-media/accounts", "/social-media/compose", "/plans", "/settings"]) {
      expect(msg.html).toContain(`${SOCIAL_BASE}${path}`);
      expect(msg.text).toContain(`${SOCIAL_BASE}${path}`);
    }
    expect(msg.html).toContain("Open ConstructHUB Social");
    expect(msg.text).toContain("you have a ConstructHUB Social account");
    // The contractor suite's first steps stay out of it.
    expect(msg.text).not.toContain("Google Business Profile");
    expect(msg.text).not.toContain("Choose a plan");
  });

  it("the main-site one is unchanged", () => {
    const msg = welcomeEmail({ displayName: "Pat Builder", email: "pat@example.invalid", baseUrl: MAIN_BASE });
    expect(msg.subject).toBe("Welcome to ConstructHUB, Pat Builder");
    expect(msg.text).toMatch(/1\. Choose a plan/);
    expect(msg.html).toContain(`${MAIN_BASE}/crm`);
    expect(msg.text).toContain("Google Business Profile");
    expect(msg.text).not.toContain("ConstructHUB Social");
    expect(msg.text).not.toContain("Publish your first post");
  });
});
