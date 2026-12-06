import express from "express";
const app=express();
const port=Number(process.env.PORT??4000);
app.use(express.json());
app.get("/health",(_req,res)=>res.json({status:"ok",service:"api-gateway"}));
app.listen(port,()=>console.log(`ParikshaHub API gateway listening on port ${port}`));


