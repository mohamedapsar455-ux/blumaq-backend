const mongoose = require('mongoose');

// Wishlists of visitors who are not signed in, keyed by a random ID kept in their browser.
// Used only for the aggregate "Product In Wishlist" report; removed after 180 days without changes.
const guestWishlistSchema = new mongoose.Schema(
  {
    guestId: { type: String, required: true },
    items: [
      {
        product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
        addedAt: { type: Date, default: Date.now },
      },
    ],
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, collection: 'guest_wishlists' },
);

guestWishlistSchema.index({ guestId: 1 }, { unique: true });
guestWishlistSchema.index({ 'items.product': 1 });
guestWishlistSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('GuestWishlist', guestWishlistSchema);
