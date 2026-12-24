import type { ComponentProps } from "react";
import logoSrc from "@/assets/logo.svg";

const Logo = ({ ...props }: ComponentProps<"div">) => {
  return (
    <div {...props}>
      <img 
        src={logoSrc} 
        alt="Logo" 
        width={33}
        height={28}
      />
    </div>
  );
};

export default Logo;
