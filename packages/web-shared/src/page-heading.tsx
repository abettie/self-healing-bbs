import { createContext, useContext, useEffect, useRef } from 'react';

export const AppNameContext = createContext('');

/** 画面の見出し。表示したときに focus を移し、文書の title も変える。 */
export const PageHeading = ({ title }: { title: string }) => {
  const appName = useContext(AppNameContext);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    heading.current?.focus();
  }, []);

  return (
    <>
      <title>{`${title} | ${appName}`}</title>
      <h1 ref={heading} tabIndex={-1}>
        {title}
      </h1>
    </>
  );
};
