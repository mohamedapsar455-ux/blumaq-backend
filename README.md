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
