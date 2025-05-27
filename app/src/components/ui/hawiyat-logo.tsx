const HawiyatLogo = ({ ...props }: React.ComponentProps<"svg">) => {
  return (
    <svg
      width="33"
      height="28"
      viewBox="0 0 33 28"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      <path d="M0 6.8584V20.5755L11.879 13.717L0 6.8584Z" fill="currentColor" opacity="0.75"/>
      <path d="M11.879 0V13.7171L0 6.85861L11.879 0Z" fill="currentColor" opacity="0.85"/>
      <path d="M23.7585 6.8585L11.8789 0V13.7171L23.7585 6.8585Z" fill="currentColor"/>
      <path d="M23.7585 6.8584V20.5755L11.8789 13.717L23.7585 6.8584Z" fill="currentColor" opacity="0.5"/>
      <path d="M11.8789 13.7173V27.4344L23.7585 20.5758L11.8789 13.7173Z" fill="currentColor" opacity="0.5"/>
      <path d="M0 20.5758L11.879 27.4344V13.7173L0 20.5758Z" fill="currentColor" opacity="0.75"/>
      <path d="M11.8789 27.4342L32.9999 23.0553L24.5213 16.597L23.7585 16.042V20.5756L11.8789 27.4342Z" fill="currentColor" opacity="0.6"/>
    </svg>
  );
};

export default HawiyatLogo;