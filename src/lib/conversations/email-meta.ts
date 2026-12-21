/** API view of an email thread's identity; both fields are null for every other thread type. */
export function emailMeta(c: { thread_type: string; thread_ref: string; subject: string | null }) {
  const isEmail = c.thread_type === "email";
  return { subject: isEmail ? c.subject : null, email_thread_id: isEmail ? c.thread_ref || null : null };
}
