# Blumaq Diamonds Backend

## Asset storage

Uploads use GridFS by default. To store newly uploaded product, category, banner, blog, logo, and video assets in Cloudinary, set these server-side environment variables:

```env
ASSET_STORAGE_PROVIDER=cloudinary
CLOUDINARY_CLOUD_NAME=your-cloud-name
CLOUDINARY_API_KEY=your-api-key
CLOUDINARY_API_SECRET=your-api-secret
```

Keep the API secret in the backend environment only. Existing asset records continue to use their recorded storage provider; switching this setting does not migrate existing GridFS files. New uploads are saved to Cloudinary and continue to be referenced through the existing asset IDs and API routes.

To move existing public assets, make sure the machine running the migration is allowed by MongoDB Atlas Network Access, then run:

```sh
npm run assets:migrate-cloudinary -- --execute
```

The migration updates each asset record only after all of its files upload successfully, then removes that asset's old GridFS files. Private customer enquiry samples are not included.

## Transactional email (Gmail SMTP)

The backend sends these emails through any SMTP server, using the built-in client in `src/services/mailer.service.js` (no extra package):

| Email | Sent when | If sending fails |
| --- | --- | --- |
| Order confirmation | Razorpay payment is verified (checkout callback, webhook or status check) | Logged; the order stays paid |
| Order status update | An admin changes the order status (confirmed, processing, out for delivery, delivered, cancelled, returned) | Logged; the status change stays |
| Shipping update | An admin adds a tracking number | Logged; the shipment details stay |
| Password reset | A customer requests a reset (6-digit code plus single-use link, valid 10 minutes) | Logged; the reset is withdrawn and the customer sees the same neutral message as for an unknown email |
| Password changed | Password changed from the account page or by reset | Logged |

Set these variables in the backend environment (see `.env.example`):

```env
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465            # or 587
SMTP_SECURE=true         # true for 465 (TLS); false for 587 (STARTTLS is then required)
SMTP_USER=store@gmail.com
SMTP_PASS=app-password   # 16-character Google app password; spaces are ignored
SMTP_FROM=store@gmail.com
SMTP_FROM_NAME=Blumaq Diamonds
USER_SITE_URL=https://your-store-domain   # used for links in emails
```

Gmail setup:

1. Turn on 2-Step Verification for the sending Google account.
2. Create an app password at Google Account → Security → App passwords, and use it as `SMTP_PASS`. A normal Gmail password will not work. Google Workspace admins may need to allow app passwords for the account.
3. Set `SMTP_FROM` to the same Gmail address, or to an alias verified under Gmail → Settings → Accounts → "Send mail as".
4. Gmail limits sending to about 500 recipients a day for consumer accounts (more for Workspace). Use a transactional provider such as Brevo when volume grows; only the `SMTP_*` values change.

Credentials, reset codes and tokens are never logged. Mail failures are logged with the event and order number only. Tests use an injected `mailTransport` and never contact a mail server.

## Checkout and payment status

Checkout saves the customer's details as an order **before** payment (`POST /api/customer/order-enquiry`, status `pending`, payment `pending`), so admins can see every attempt under Orders. Prices and totals are calculated on the server. The idempotency key prevents duplicate orders, and resubmitting the same key before payment updates the contact details and address.

Only verified results change the payment status:

- `paid`: the signed checkout callback (`/payment/razorpay/verify`, confirmed with Razorpay), or a signed webhook (`payment.captured`, `order.paid`).
- `failed`: Razorpay reports a failed attempt (from the webhook, or when the checkout reports a problem and the backend checks the order with Razorpay).
- `cancelled`: the customer closed the payment window and Razorpay shows no attempt. The order stays open, so the customer can retry with the same Razorpay order.

A paid order is never downgraded. There is no automatic expiry: admins see unpaid orders flagged in the Orders list and can cancel them with the existing *pending → cancelled* status change. Set `RAZORPAY_WEBHOOK_SECRET` and register the webhook so that payments completed after the browser closes are still recorded.
