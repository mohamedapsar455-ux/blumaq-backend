const defaults = {
  "welcome": "Welcome to the exclusive world of Premium quality Diamond Jewellery",
  "ringTitle": "New Rings",
  "ringText": "Discover our latest ring collection, where timeless artistry meets modern sophistication.",
  "weddingTitle": "Wedding Collection",
  "weddingText": "Celebrate your love story with our exquisite wedding jewelry collection",
  "aboutTitle": "About Blumaq Diamonds",
  "aboutText": "We are the 4th generation business In Gems and Diamonds. We manufacture our own diamond Jewellery. We are dealing only with IF/VVS quality and EF colour diamonds. Our Diamond cut are ideal cut natural diamonds and our Diamonds are **DOSHAM-FREE** natural diamonds. We are sourcing our diamonds directly from Mines and we assort our Diamonds for jewellery setting. We are specialized in South Indian traditional diamond Jewellery and our unique craftsmanship makes our jewellery more elegant. Our Diamonds are Certified by International Gemological Institute and our Jewellery are **100% HUID Hallmarked.**",
  "buybackTitle": "Buy-back Policy",
  "buybackText": "Customer can exchange their Diamond Jewellery which are purchased in Blumaq Diamond. Our jewellery will be exchanged only after due examination of authenticity of jewellery, weight and quality of the jewellery.\n\nOur Buy back will also include deduction of wastage charges, gst and 10% on diamond value.",
  "goldTitle": "Gold to Diamond Jewellery",
  "goldText": "Customer can give their old gold or Gold Coins/Gold Bar for their Diamond Jewellery purchase. Gold weight in our Diamond Jewellery will be calculated based on Old Gold weight and purity.",
  "solitaireTitle": "Solitaire Diamond Jewellery and Solitaire Diamonds",
  "solitaireText": "We also make Solitaire Diamond Rings on pre-order basis. We also sell Solitaire Diamond Stone for the customers on pre-order basis.",
  "addressTitle": "Office Address",
  "address": "AK Towers, Vaigai Colony, Madurai, Sathamangalam, Tamil Nadu 625020",
  "phoneTitle": "Phone Number",
  "phone": "+91-8807360600",
  "secondPhone": "+91-9791200916",
  "emailTitle": "Email Address",
  "email": "blumaqdiamonds@gmail.com"
};

const slots = ["banner","rings","wedding","gold","solitaire","pattern","gallery1","gallery2","gallery3","gallery4","gallery5","gallery6"];

function storyData(section) {
  const text = { ...defaults, ...section?.rule };
  if (/323\s*,?\s*AK Towers|80 feet Road|Anna Nagar/i.test(text.address || '')) {
    text.address = defaults.address;
  }
  return {
    text,
    images: Object.fromEntries(slots.map(key => [key, section?.media?.[key] || null])),
    version: section ? section.__v ?? 0 : null,
  };
}

module.exports = { defaults, slots, storyData };
