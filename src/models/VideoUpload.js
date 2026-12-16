const mongoose = require('mongoose');

const videoUploadSchema = new mongoose.Schema({
  originalFilename: { type: String, required: true, maxlength: 255 },
  totalSize: { type: Number, required: true, min: 1 },
  chunkSize: { type: Number, required: true },
  chunkCount: { type: Number, required: true },
  uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff', required: true },
  chunks: [{ fileId: { type: mongoose.Schema.Types.ObjectId, required: true }, size: { type: Number, required: true }, checksum: { type: String, required: true } }],
  expiresAt: { type: Date, required: true },
}, { timestamps: true, collection: 'video_uploads' });

module.exports = mongoose.model('VideoUpload', videoUploadSchema);
