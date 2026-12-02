<?php
// Isolated lab initialization for FormPilot Stage 5M Dolibarr qualification.
// Configures synthetic company tenant, disables outbound mail, creates least-privilege
// operator/reader accounts, and seeds one pre-existing synthetic Third Party prospect.
define('NOLOGIN', 1);
define('NOCSRFCHECK', 1);
require '/var/www/html/master.inc.php';
require_once DOL_DOCUMENT_ROOT . '/core/lib/admin.lib.php';
require_once DOL_DOCUMENT_ROOT . '/user/class/user.class.php';
require_once DOL_DOCUMENT_ROOT . '/societe/class/societe.class.php';

$opPass = getenv('FP_DOLI_OPERATOR');
$rdPass = getenv('FP_DOLI_READER');
if (!$opPass || !$rdPass) {
    fwrite(STDERR, "Missing FP_DOLI_OPERATOR or FP_DOLI_READER env.\n");
    exit(1);
}

$admin = new User($db);
$admin->fetch(1);
$admin->getrights();

// 1. Activate Third Parties module, set tenant name + country, disable outbound mail, set leopard customer/prospect code addon
activateModule('modSociete');
dolibarr_set_const($db, 'MAIN_INFO_SOCIETE_NOM', 'FormPilot Dolibarr Lab', 'chaine', 0, '', $conf->entity);
dolibarr_set_const($db, 'MAIN_INFO_SOCIETE_COUNTRY', '140:MY:Malaysia', 'chaine', 0, '', $conf->entity);
dolibarr_set_const($db, 'MAIN_DISABLE_ALL_MAILS', '1', 'chaine', 0, '', $conf->entity);
dolibarr_set_const($db, 'SOCIETE_CODECLIENT_ADDON', 'mod_codeclient_leopard', 'chaine', 0, '', $conf->entity);
dolibarr_set_const($db, 'SOCIETE_CODECLIENT_REQUIRED', '1', 'chaine', 0, '', $conf->entity);
dolibarr_set_const($db, 'MAIN_USE_JQUERY_DATATABLES', '0', 'chaine', 0, '', $conf->entity);
dolibarr_set_const($db, 'MAIN_DISABLE_AJAX_COMBOX', '1', 'chaine', 0, '', $conf->entity);

function ensureUser($db, $admin, $login, $lastname, $firstname, $password, $rightIds) {
    $u = new User($db);
    $res = $u->fetch('', $login);
    if ($res <= 0) {
        $u->login = $login;
        $u->lastname = $lastname;
        $u->firstname = $firstname;
        $u->pass = $password;
        $u->admin = 0;
        $u->statut = 1;
        $uid = $u->create($admin);
        if ($uid <= 0) {
            fwrite(STDERR, "Failed to create user $login: " . $u->error . "\n");
            exit(1);
        }
        $u->setPassword($admin, $password, 0, 0, 1);
    } else {
        $u->lastname = $lastname;
        $u->firstname = $firstname;
        $u->update($admin);
        $u->setPassword($admin, $password, 0, 0, 1);
    }
    // Reset rights to strict least privilege
    $db->query("DELETE FROM " . MAIN_DB_PREFIX . "user_rights WHERE fk_user = " . ((int) $u->id));
    foreach ($rightIds as $rid) {
        $u->addrights($rid);
    }
    return $u;
}

// Inspect Third Parties (societe) rights in llx_rights_def
$sql = "SELECT id, perms, subperms FROM " . MAIN_DB_PREFIX . "rights_def WHERE module = 'societe'";
$resql = $db->query($sql);
$rights = [];
while ($obj = $db->fetch_object($resql)) {
    $key = $obj->perms . ($obj->subperms ? ':' . $obj->subperms : '');
    $rights[$key] = (int) $obj->id;
}
echo "Societe rights: " . json_encode($rights) . "\n";

// Operator: read (lire) + create/write (creer) + see all third parties (client:voir), NO delete (supprimer)
$opRights = array_values(array_filter([
    $rights['lire'] ?? null,
    $rights['creer'] ?? null,
    $rights['client:voir'] ?? null,
]));
// Reader: read ONLY (lire + client:voir), NO create/modify/delete!
$rdRights = array_values(array_filter([
    $rights['lire'] ?? null,
    $rights['client:voir'] ?? null,
]));

$opUser = ensureUser($db, $admin, 'fp-doli-operator', 'FormPilot', 'DoliOp', $opPass, $opRights);
$rdUser = ensureUser($db, $admin, 'fp-doli-reader', 'FormPilot', 'DoliRead', $rdPass, $rdRights);

// Seed ONE isolated pre-existing synthetic Third Party prospect (idempotent by code_client)
$seedCode = 'FP-DOLI-SEED-01';
$check = $db->query("SELECT rowid FROM " . MAIN_DB_PREFIX . "societe WHERE code_client = '" . $db->escape($seedCode) . "'");
$existingSeed = $check ? $db->fetch_object($check) : null;
if ($existingSeed) {
    $seedId = (int) $existingSeed->rowid;
} else {
    $soc = new Societe($db);
    $soc->name = 'Meridian Synthetic Optics';
    $soc->code_client = $seedCode;
    $soc->client = 2; // Prospect
    $soc->fournisseur = 0;
    $soc->email = 'meridian.seed@example.invalid';
    $soc->address = '14 Lab Crescent, Penang';
    $soc->status = 1;
    $seedId = $soc->create($admin);
    if ($seedId <= 0) {
        fwrite(STDERR, "Failed to create synthetic seed: " . $soc->error . " " . implode('; ', $soc->errors) . "\n");
        exit(1);
    }
}

echo json_encode([
    'ok' => true,
    'tenant' => 'FormPilot Dolibarr Lab',
    'operatorId' => (int) $opUser->id,
    'operatorRights' => $opRights,
    'readerId' => (int) $rdUser->id,
    'readerRights' => $rdRights,
    'seedId' => $seedId,
    'seedCode' => $seedCode,
    'seedName' => 'Meridian Synthetic Optics',
], JSON_PRETTY_PRINT) . "\n";
