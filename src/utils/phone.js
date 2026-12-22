const isValidIndianMobile = (value) => {
  const phone = String(value ?? '');
  return /^[6-9]\d{9}$/.test(phone) && !/^(\d)\1{9}$/.test(phone);
};

module.exports = { isValidIndianMobile };
