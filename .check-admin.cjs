const { chromium } = require('playwright');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const db = require('./tests/helpers/db.js');
const {createApp} = require('./src/app.js');
const path = require('path');
const assert = require('node:assert/strict');
const random = () => require('crypto').randomBytes(32).toString('hex');
(async()=>{
  let browser, server;
  try {
    await db.setupDB();
    require('./src/models/index.js');
    const host = 'http://localhost:4197';
    const env = { NODE_ENV:'production', USER_SITE_URL:host, ADMIN_PANEL_URL:host, JWT_STAFF_SECRET:random(), JWT_CUSTOMER_SECRET:random(), CSRF_SECRET:random(), REFRESH_TOKEN_SECRET:random() };
    const password=random();await mongoose.model('Staff').create({name:'Fixture',email:'test@example.invalid',passwordHash:await require('bcrypt').hash(password, 5),isSuperAdmin:true,status:'active'});
    await mongoose.model('Category').create({name:'Rings',slug:'rings'});
    await mongoose.model('Banner').create({type:'hero',displayOrder:0,published:true});
    const app=express(),api=createApp(env);
    app.use((req,res,next)=>req.path.startsWith('/api/') ? api(req,res,next):next());
    const dir=path.resolve('../Admin-panel/dist');
    app.use(express.static(dir));
    app.use((req,res)=>res.sendFile(path.join(dir,'index.html')));
    server=app.listen(4197,'127.0.0.1');
    browser=await chromium.launch();
    const page=await browser.newPage();
    await page.route('**/*',r=>r.request().url().startsWith(host+'/')?r.continue():r.abort());
    page.on('pageerror',e=>console.log('error',e.message));
    page.on('response',r=>{if(r.status()>=400)console.log(r.status(),new URL(r.url()).pathname)});
    page.setDefaultTimeout(12000);
    const read=async endpoint=>(await (await page.request.get(host+'/api/'+endpoint)).json()).data;
    await page.goto(host+'/admin/category/view');
    await page.locator('input[type=email]').fill('test@example.invalid');
    await page.locator('input[type=password]').fill(password);
    await page.locator('button[type=submit]').click();
    await page.waitForURL(host+'/admin/category/view');
    console.log('login passed');
    for(const label of ['Show Rings on home page','Enable Rings','Enable Rings']){
      const save=page.waitForResponse(r=>r.request().method()==='PUT');
      await page.getByRole('switch',{name:label}).click();
      assert.equal((await save).status(),200);
      const cats=await read('categories');
      console.log('visibility',cats.length,cats[0]?.showOnHome);
      assert.equal(cats[0]?.showOnHome ?? false,false);
    }
    await page.goto(host+'/admin/banner/list');
    await page.getByText('Curated collections and categories',{exact:true}).click();
    const input=page.getByLabel('Bridal',{exact:true}).filter({visible:true}).first();
    const file={name:'fixture.png',mimeType:'image/png',buffer:await require('sharp')({create:{width:100,height:100,channels:3,background:'red'}}).png().toBuffer()};
    await input.setInputFiles(file);
    await page.getByRole('button',{name:'Replace image',exact:true}).first().click();
    await page.getByText('Image updated.',{exact:true}).waitFor();
    const home=await read('homepage');
    const id=home.sections.find(row=>row.key==='posters').media.bridal;
    assert.equal((await page.request.get(host+'/api/assets/'+id+'/s')).status(),200);
    console.log('GridFS section passed');
    await page.getByText('Replace live images',{exact:true}).click();
    await page.getByLabel('Mobile',{exact:true}).setInputFiles(file);
    const saved=page.waitForResponse(r=>r.request().method()==='PUT');
    await page.getByRole('button',{name:'Replace image',exact:true}).first().click();
    assert.equal((await saved).status(),200);
    assert.equal((await read('homepage')).banners[0].mobileImage,id);
    console.log('live hero passed');
  }finally{await browser?.close();server?.close();await db.teardownDB()}
})().catch(e=>{console.error(e);process.exitCode=1});

