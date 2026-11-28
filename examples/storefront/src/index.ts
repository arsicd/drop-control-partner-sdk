import "./env.ts";
import { API_PORT, createApiServer } from "./api.ts";
import { WEB_PORT, createStaticServer } from "./static.ts";

createApiServer().listen(API_PORT, () => {
  console.log(`api        http://127.0.0.1:${API_PORT}`);
});

createStaticServer().listen(WEB_PORT, () => {
  console.log(`storefront http://127.0.0.1:${WEB_PORT}`);
});
