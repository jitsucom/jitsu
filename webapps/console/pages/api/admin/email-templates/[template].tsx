import { Api, nextJsApiHandler, verifyAdmin } from "../../../../lib/api";
import * as emailTemplates from "../../../../lib/server/templates";
import mjml2html from "mjml";
import { z } from "zod";
import { renderToString } from "react-dom/server";
import { ApiError } from "../../../../lib/shared/errors";

export const api: Api = {
  POST: {
    // Semantic read — renders MJML to HTML, no DB writes. Safe during maintenance.
    allowDuringMaintenance: true,
    types: {
      body: z.object({
        props: z.any(),
      }),
      query: z.object({
        template: z.any(),
      }),
    },
    auth: true,
    handle: async ({ user, body, query }) => {
      await verifyAdmin(user);
      // Own exports only: `query.template` is the caller's text, so `constructor` or `toString` must not resolve.
      if (typeof query.template !== "string" || !Object.hasOwn(emailTemplates, query.template)) {
        throw new ApiError("Unknown email template", { status: 400 });
      }
      const EmailComponent = emailTemplates[query.template];
      const str = renderToString(<EmailComponent {...(body.props || {})} />);
      const renderedEmail = await mjml2html(str, {
        validationLevel: "soft",
      });
      return {
        html: renderedEmail.html,
        allProps: renderedEmail,
      };
    },
  },
};

export default nextJsApiHandler(api);
