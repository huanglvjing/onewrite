import { createPackageBuildConfig } from "../../tsdown.shared.ts";

export default createPackageBuildConfig({
  deps: {
    neverBundle: ["react", "react/jsx-runtime", "@tanstack/react-query"],
  },
});
