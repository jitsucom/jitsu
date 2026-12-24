import { useEffect } from "react";
import { useRouter } from "next/router";
import { LoadingAnimation } from "../GlobalLoader/GlobalLoader";
import { captureReturnUrl, addReturnUrlToSignin } from "../../lib/auth-redirect";

export const Redirect: React.FC<{ href: string; title?: string; replace?: boolean }> = ({ title, href, replace }) => {
  const router = useRouter();
  useEffect(() => {
    if (replace) router.replace(href);
    else router.push(href);
  }, [router, href, replace]);
  return <LoadingAnimation title={title ?? `Redirecting...`} />;
};

export const RedirectToSignIn: React.FC<{ title?: string }> = ({ title }) => {
  const router = useRouter();
  useEffect(() => {
    const returnUrl = captureReturnUrl(router);
    const signinUrlWithReturn = addReturnUrlToSignin("/signin", returnUrl);
    router.push(signinUrlWithReturn);
  }, [router]);

  return <LoadingAnimation title={title ?? `Redirecting...`} />;
};
