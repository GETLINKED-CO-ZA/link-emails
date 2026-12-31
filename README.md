# LINK Email Distribution Suite

Deploy to Vercel and set the existing environment variables:

- `BREVO_API_KEY`
- `SENDER_EMAIL`
- `SENDER_NAME`
- `APP_PASSWORD` (optional; defaults to the existing application password)

## CSV contact personalisation

In the Recipients step, upload a CSV file with a header row containing `first_name` and `email`. The importer also recognises `First Name` and `Email Address`. Uploading a CSV replaces the recipient email list in the text area. The text area remains editable and manual email-only recipient entry remains supported.

In the composer, use the **+ First name** button in the subject or message editor. It inserts `{{first_name}}`. This placeholder is replaced separately for each recipient using the uploaded CSV data. If a recipient has no first name, the placeholder is replaced with an empty string.

The API also recognises `{{firstName}}` and `{{ contact.FIRSTNAME }}` for compatibility.

All existing email layout, image uploads, attachments, password protection, individual delivery, and founder-copy behaviour are retained.
