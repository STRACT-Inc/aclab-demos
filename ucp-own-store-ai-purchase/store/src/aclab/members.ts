// デモの会員(架空)。ACLAB Store の元のデモには住所録が無いので、会員連携の検証のためにここで足した。
// パスワードは画面に表示するデモ用の値で、実在の個人情報は含まない。
export interface Member {
  id: string;
  full_name: string;
  first_name: string;
  last_name: string;
  email: string;
  password: string;
  addresses: Array<{
    id: string;
    label: string;
    first_name: string;
    last_name: string;
    street_address: string;
    address_locality: string;
    address_region: string;
    postal_code: string;
    address_country: string;
  }>;
}

export const DEMO_MEMBERS: Member[] = [
  {
    id: "member_hanako",
    full_name: "山田 花子",
    first_name: "花子",
    last_name: "山田",
    email: "hanako@example.jp",
    password: "aclab-demo",
    addresses: [
      {
        id: "addr_home",
        label: "自宅",
        first_name: "花子",
        last_name: "山田",
        street_address: "千代田1-1",
        address_locality: "千代田区",
        address_region: "東京都",
        postal_code: "100-0001",
        address_country: "JP",
      },
      {
        id: "addr_parents",
        label: "実家",
        first_name: "太郎",
        last_name: "山田",
        street_address: "梅田1-1",
        address_locality: "大阪市北区",
        address_region: "大阪府",
        postal_code: "530-0001",
        address_country: "JP",
      },
    ],
  },
];

export const findMemberByEmail = (email: string) => DEMO_MEMBERS.find((m) => m.email === email.trim().toLowerCase());
export const findMember = (id: string) => DEMO_MEMBERS.find((m) => m.id === id);
