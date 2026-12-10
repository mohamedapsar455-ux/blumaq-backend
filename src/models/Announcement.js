const mongoose = require('mongoose');

const announcementSchema = new mongoose.Schema(
  {
    status: { type: String, enum: ['active', 'inactive'], default: 'inactive' },
    backgroundColor: {
      type: String,
      match: /^#[0-9a-fA-F]{6}$/,
      default: '#0c1b2f',
    },
    textColor: {
      type: String,
      match: /^#[0-9a-fA-F]{6}$/,
      default: '#ffffff',
    },
    text: { type: String, maxlength: 200, trim: true },
    publishedAt: Date,
    publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
  },
  { timestamps: true, collection: 'announcements' },
);

module.exports = mongoose.model('Announcement', announcementSchema);
