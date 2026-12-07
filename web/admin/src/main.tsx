// base 必须最先求值：后续分包的加载地址依赖它注册的全局函数。
import { adminBase } from "./base";
import "./styles.css";

import { Toaster, TooltipProvider } from "@liteshop/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { queryClient } from "./lib/api";
import { createAppRouter } from "./router";

const router = createAppRouter(adminBase);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={200}>
        <RouterProvider router={router} />
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  </StrictMode>,
);
