import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const sharedAssets = {
  name: "kakudo-shared-assets",
  transformIndexHtml: {
    order: "post",
    handler: () => [
      { tag: "link", attrs: { rel: "stylesheet", href: "/shared/demo-layout.css" }, injectTo: "head-prepend" },
      { tag: "link", attrs: { rel: "stylesheet", href: "/shared/demo-components.css" }, injectTo: "head-prepend" },
      { tag: "script", attrs: { src: "/shared/demo-navigation.js", defer: true }, injectTo: "head-prepend" },
      { tag: "script", attrs: { src: "/shared/calculation-help.js", defer: true }, injectTo: "head-prepend" },
      { tag: "script", attrs: { src: "/shared/project-records.js", defer: true }, injectTo: "head-prepend" },
    ],
  },
};

export default defineConfig({
  root: "web",
  base: "/project-value/",
  plugins: [tailwindcss(), react(), sharedAssets],
  build: { outDir: "../dist", emptyOutDir: true },
});
