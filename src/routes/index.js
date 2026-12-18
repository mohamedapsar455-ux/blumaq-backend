const { createRouter: productsRouter } = require('./products');
const { createRouter: categoriesRouter } = require('./categories');
const { createRouter: tagsRouter } = require('./tags');
const { createRouter: homepageRouter } = require('./homepage');
const { createRouter: settingsRouter } = require('./settings');
const { createRouter: assetsRouter } = require('./assets');
const { createRouter: authRouter } = require('./auth');
const { createRouter: dashboardRouter } = require('./dashboard');
const { createRouter: ratesRouter } = require('./rates');
const { createRouter: phase5CommerceRouter } = require('./phase5-commerce');
const { createRouter: phase5ContentRouter } = require('./phase5-content');
const { createRouter: phase5CouponsRouter } = require('./phase5-coupons');
const { createRouter: phase5EditorialRouter, createPublicPagesRouter } = require('./phase5-editorial');
const { createRouter: customerRouter } = require('./customer');
const { createRouter: blogsRouter } = require('./blogs');
const { createRouter: enquiriesRouter, createPublicRouter: publicEnquiriesRouter } = require('./phase5-enquiries');
const { createRouter: staffManagementRouter } = require('./staff-management');
const { createRouter: customJewelleryRouter, createPublicRouter: publicCustomJewelleryRouter } = require('./custom-jewellery');

function mountRoutes(app, env) {
  app.use('/api/products', productsRouter(env));
  app.use('/api/categories', categoriesRouter(env));
  app.use('/api/tags', tagsRouter(env));
  app.use('/api/homepage', homepageRouter(env));
  app.use('/api/settings', settingsRouter(env));
  app.use('/api/assets', assetsRouter(env));
  app.use('/api/admin/auth', authRouter(env));
  app.use('/api/admin/dashboard', dashboardRouter(env));
  app.use('/api/admin/rates', ratesRouter(env));
  app.use('/api/admin/commerce', phase5CommerceRouter(env));
  app.use('/api/admin/content', phase5ContentRouter(env));
  app.use('/api/admin/coupons', phase5CouponsRouter(env));
  app.use('/api/admin/editorial', phase5EditorialRouter(env));
  app.use('/api/pages', createPublicPagesRouter(env));
  app.use('/api/blogs', blogsRouter(env));
  app.use('/api/customer', customerRouter(env));
  app.use('/api/admin/enquiries', enquiriesRouter(env));
  app.use('/api/enquiries', publicEnquiriesRouter(env));
  app.use('/api/admin/staff', staffManagementRouter(env));
  app.use('/api/custom-jewellery', publicCustomJewelleryRouter(env));
  app.use('/api/admin/custom-jewellery', customJewelleryRouter(env));
}

module.exports = { mountRoutes };
