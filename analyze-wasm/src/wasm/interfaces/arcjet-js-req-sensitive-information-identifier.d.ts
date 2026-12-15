export namespace ArcjetJsReqSensitiveInformationIdentifier {
  export function detect(tokens: Array<string>): Array<SensitiveInfoEntity | undefined>;
}
export type SensitiveInfoEntity = SensitiveInfoEntityEmail | SensitiveInfoEntityPhoneNumber | SensitiveInfoEntityIpAddress | SensitiveInfoEntityCreditCardNumber | SensitiveInfoEntityCustom | SensitiveInfoEntityMedicalRecordNumber | SensitiveInfoEntityHealthPlanBeneficiaryNumber | SensitiveInfoEntityLicensePlateNumber | SensitiveInfoEntityVehicleIdentificationNumber | SensitiveInfoEntityDeviceIdentifier;
export interface SensitiveInfoEntityEmail {
  tag: 'email',
}
export interface SensitiveInfoEntityPhoneNumber {
  tag: 'phone-number',
}
export interface SensitiveInfoEntityIpAddress {
  tag: 'ip-address',
}
export interface SensitiveInfoEntityCreditCardNumber {
  tag: 'credit-card-number',
}
export interface SensitiveInfoEntityCustom {
  tag: 'custom',
  val: string,
}
export interface SensitiveInfoEntityMedicalRecordNumber {
  tag: 'medical-record-number',
}
export interface SensitiveInfoEntityHealthPlanBeneficiaryNumber {
  tag: 'health-plan-beneficiary-number',
}
export interface SensitiveInfoEntityLicensePlateNumber {
  tag: 'license-plate-number',
}
export interface SensitiveInfoEntityVehicleIdentificationNumber {
  tag: 'vehicle-identification-number',
}
export interface SensitiveInfoEntityDeviceIdentifier {
  tag: 'device-identifier',
}
