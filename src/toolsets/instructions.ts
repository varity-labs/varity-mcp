import { CHAT_AND_BUILD_URL } from "../utils/public-api.js";

/**
 * The stdio server's MCP `instructions` (journey 2.3.29 r3: clients put
 * instructions in the system prompt). Routes the user's own folder to
 * varity_deploy and, when Varity cannot take a folder, to Chat and Build;
 * it names no other host (directory policy, PLAN-R1 M1). The
 * hosted surface has no local folder and keeps its own text
 * (`toolsets/remote.ts`). At most 512 characters: some hosts read no more.
 */
export const SERVER_RULES =
  "To deploy the current folder, call varity_deploy with its absolute path. " +
  "Ask before sending code. If available, Varity can save a private copy (.gitignore applies; secret files stay local). " +
  "Poll varity_deploy_status by id until run_status is terminal. Report serving_status separately. Connect with varity_login; never ask for a key in chat. " +
  `If varity_deploy answers UPLOAD_UNAVAILABLE, offer Varity's Chat and Build: ${CHAT_AND_BUILD_URL}`;
