const mongoose = require('mongoose');

const videoUploadChunkSchema = new mongoose.Schema({
  uploadId: { type: mongoose.Schema.Types.ObjectId, ref: 'VideoUpload', required: true },
  index: { type: Number, required: true, min: 0 },
  fileId: { type: mongoose.Schema.Types.ObjectId, required: true },
  size: { type: Number, required: true, min: 1 },
  checksum: { type: String, required: true },
}, { timestamps: true, collection: 'video_upload_chunks' });

videoUploadChunkSchema.index({ uploadId: 1, index: 1 }, { unique: true });

module.exports = mongoose.model('VideoUploadChunk', videoUploadChunkSchema);
